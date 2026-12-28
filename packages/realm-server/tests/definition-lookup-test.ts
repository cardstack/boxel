import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import {
  CachingDefinitionLookup,
  DefinitionReadScope,
  IndexQueryEngine,
  isFilterRefersToNonexistentTypeError,
  isTransientDefinitionLookupError,
  internalKeyFor,
  logger,
  mintRealmLoaderEpoch,
  trimExecutableExtension,
  type CacheScope,
  type DefinitionLookup,
  type ErrorEntry,
  type JobInfo,
  type ModuleDefinitionResult,
  type ModulePrerenderArgs,
  type ModuleRenderResponse,
  type OperationLoweringDiagnostic,
  type Prerenderer,
  type Reader,
  rri,
  TRANSIENT_MODULE_FAILURE_LIMIT,
  VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  preWarmModulesTable,
  realmCardModulesToWarm,
} from '@cardstack/runtime-common/index-runner/prewarm-modules';
import type { DependencyIndexRow } from '@cardstack/runtime-common/index-writer';
import {
  setupPermissionedRealmsCached,
  createVirtualNetwork,
  closeTestPgAdapter,
  createTestPgAdapter,
  prepareTestDB,
  testCreatePrerenderAuth,
} from './helpers/index.ts';
import type { PgAdapter } from '@cardstack/postgres/pg-adapter';

function buildDefinition(
  moduleURL: string,
  name: string,
): ModuleDefinitionResult {
  let moduleAlias = trimExecutableExtension(rri(moduleURL));
  return {
    type: 'definition',
    moduleURL: moduleAlias,
    definition: {
      type: 'card-def',
      codeRef: {
        module: rri(moduleAlias),
        name,
      },
      displayName: name,
      fields: {},
      fieldDefs: {},
    },
    types: [],
  };
}

function buildModuleError(
  moduleURL: string,
  message: string,
  deps: string[] = [],
  additionalErrors: ErrorEntry['error']['additionalErrors'] = null,
): ErrorEntry {
  return {
    type: 'module-error',
    error: {
      id: moduleURL,
      message,
      status: 404,
      title: 'Module error',
      deps,
      additionalErrors,
    },
  };
}

function buildModuleResponse(
  moduleURL: string,
  name: string,
  deps: string[],
  error?: ErrorEntry,
): ModuleRenderResponse {
  // Internal keys produced here are URL-form; they don't depend on any
  // realm-mapping context, so an empty VirtualNetwork suffices.
  let definitionId = internalKeyFor(
    { module: rri(moduleURL), name },
    undefined,
    new VirtualNetwork(),
  );
  let definitions = error
    ? {}
    : {
        [definitionId]: buildDefinition(moduleURL, name),
      };
  return {
    id: moduleURL,
    status: error ? 'error' : 'ready',
    nonce: 'test-nonce',
    isShimmed: false,
    lastModified: Date.now(),
    createdAt: Date.now(),
    deps,
    definitions,
    error,
  };
}

module(basename(import.meta.filename), function () {
  module('DefinitionLookup', function (hooks) {
    let definitionLookup: CachingDefinitionLookup;
    let realmURL = 'http://127.0.0.1:4450/';
    let testUserId = '@user1:localhost';

    let mockRemotePrerenderer: Prerenderer;
    let dbAdapter: PgAdapter;
    let prerenderModuleCalls: number = 0;
    let prerenderModulePriorities: (number | undefined)[] = [];
    let prerenderModuleLoaderEpochs: (string | undefined)[] = [];
    let forceEmptyDefinitions: boolean = false;
    let virtualNetwork: VirtualNetwork;

    hooks.beforeEach(async () => {
      prerenderModuleCalls = 0;
      prerenderModulePriorities = [];
      prerenderModuleLoaderEpochs = [];
      forceEmptyDefinitions = false;
    });
    hooks.before(async () => {
      virtualNetwork = createVirtualNetwork();
      mockRemotePrerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderModuleCalls++;
          prerenderModulePriorities.push(args.priority);
          prerenderModuleLoaderEpochs.push(args.renderOptions?.loaderEpoch);
          if (forceEmptyDefinitions) {
            return Promise.resolve({
              id: 'example-id',
              status: 'ready' as const,
              nonce: '12345',
              isShimmed: false,
              lastModified: +new Date(),
              createdAt: +new Date(),
              deps: [],
              definitions: {},
              error: undefined,
            }) as Promise<ModuleRenderResponse>;
          }
          let moduleURL = new URL(args.url);
          let modulePathWithoutExtension = moduleURL.href.replace(/\.gts$/, '');
          return Promise.resolve({
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: ['dep/a', 'dep/b'],
            definitions: {
              [`${modulePathWithoutExtension}/Person`]: {
                type: 'definition',
                moduleURL: moduleURL.href,
                definition: {
                  type: 'card-def',
                  codeRef: {
                    module: rri(moduleURL.href),
                    name: 'Person',
                  },
                  displayName: 'Person',
                  fields: { name: 'f0' },
                  fieldDefs: {
                    f0: {
                      type: 'contains',
                      isPrimitive: true,
                      isComputed: false,
                      fieldOrCard: {
                        module: rri('@cardstack/base/string'),
                        name: 'default',
                      },
                      serializerName: undefined,
                    },
                  },
                },
                types: [],
              },
            },
          });
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      definitionLookup = new CachingDefinitionLookup(
        dbAdapter,
        mockRemotePrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      definitionLookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });
    });

    setupPermissionedRealmsCached(hooks, {
      realms: [
        {
          realmURL,
          permissions: {
            [testUserId]: ['read', 'write', 'realm-owner'],
          },
          fileSystem: {
            'person.gts': `
              import { CardDef, field, contains, StringField, Component } from '@cardstack/base/card-api';
              export class Person extends CardDef {
                static displayName = "Person";
                @field name = contains(StringField);
                static isolated = class extends Component<typeof this> {
                  <template>{{@model.name}}</template>
                }
              }
            `,
            // The three `BaseDef` families in one module, so the realm's own
            // indexing writes an entry of each kind into the modules table.
            'families.gts': `
              import { CardDef, FieldDef, field, contains, StringField } from '@cardstack/base/card-api';
              import { FileDef } from '@cardstack/base/file-api';
              export class Caption extends FieldDef {
                static displayName = "Caption";
                @field text = contains(StringField);
              }
              export class Photo extends CardDef {
                static displayName = "Photo";
                @field caption = contains(Caption);
              }
              export class PhotoFile extends FileDef {
                static displayName = "PhotoFile";
              }
            `,
            '1.json': {
              data: {
                attributes: {
                  name: 'Maple',
                },
                meta: {
                  adoptsFrom: {
                    module: rri('./person'),
                    name: 'Person',
                  },
                },
              },
            },
          },
        },
      ],
      onRealmSetup({ dbAdapter: pgAdapter }) {
        dbAdapter = pgAdapter;
        definitionLookup = new CachingDefinitionLookup(
          dbAdapter,
          mockRemotePrerenderer,
          virtualNetwork,
          testCreatePrerenderAuth,
        );
        definitionLookup.registerRealm({
          url: realmURL,
          async getRealmOwnerUserId() {
            return testUserId;
          },
          async visibility() {
            return 'private';
          },
        });
      },
    });

    // A file has a URL and read-only, content-derived metadata, so a consumer
    // deciding what a target supports has to be able to tell it apart from a
    // field — which means the kind the indexer derived has to survive into the
    // row a loaderless reader consults. Read straight off the row the fixture
    // realm's own indexing wrote, so this covers the real classification and
    // its persistence rather than either alone.
    test('the indexer records each BaseDef family under its own kind', async function (assert) {
      // The realm was from-scratch indexed during setup, and families.gts has
      // no instances and is imported by nothing, so the realm-wide sweep is
      // what put its row here. A module is addressable by either alias.
      let rows = (await dbAdapter.execute(
        `SELECT definitions FROM modules WHERE url = ANY($1) OR file_alias = ANY($1)`,
        { bind: [[`${realmURL}families`, `${realmURL}families.gts`]] },
      )) as { definitions: unknown }[];
      // Exactly one row: `modules` is keyed on (url, cache_scope, auth_user_id),
      // so a second row for this module would mean the lookup below is reading
      // an arbitrary one of them.
      assert.strictEqual(rows.length, 1, 'the sweep cached the module once');
      let raw = rows[0]?.definitions;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : ((raw ?? {}) as Record<string, any>);
      let byExportName = Object.fromEntries(
        Object.entries(persisted).map(([key, entry]) => [
          key.split('/').pop(),
          (entry as any).definition,
        ]),
      );
      assert.deepEqual(
        {
          Photo: byExportName.Photo?.type,
          Caption: byExportName.Caption?.type,
          PhotoFile: byExportName.PhotoFile?.type,
        },
        {
          Photo: 'card-def',
          Caption: 'field-def',
          PhotoFile: 'file-def',
        },
        'each family is recorded under its own kind',
      );
      // `displayName` names the thing a user sees, which a card and a file
      // both have and a field does not.
      assert.strictEqual(
        byExportName.Photo?.displayName,
        'Photo',
        "a card def's display name",
      );
      assert.strictEqual(
        byExportName.PhotoFile?.displayName,
        'PhotoFile',
        "a file def's display name",
      );
      assert.strictEqual(
        byExportName.Caption?.displayName,
        null,
        'the entry for a field def records none',
      );
      // A file def's own fields are captured the way a card's are, so a
      // consumer reads a file's metadata off its entry without loading the
      // module.
      assert.ok(
        'contentType' in (byExportName.PhotoFile?.fields ?? {}),
        "a file def's fields are captured",
      );
    });

    test('lookupDefinition', async function (assert) {
      // Start from a cold modules cache: the fixture realm's indexing
      // pre-warms its card modules (including person.gts), so without this
      // reset the first lookup below would hit a populated row and never
      // reach the prerenderer, breaking the call-count assertions.
      await dbAdapter.execute('DELETE FROM modules');
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );

      // second call should hit the cache and not call prerenderModule again
      definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );
    });

    test('a lookup reads only the entries the tab builder wrote', async function (assert) {
      // Start from a cold modules cache; see lookupDefinition above.
      await dbAdapter.execute('DELETE FROM modules');
      let module = rri(`${realmURL}person.gts`);
      await definitionLookup.lookupDefinition({ module, name: 'Person' });
      assert.strictEqual(prerenderModuleCalls, 1, 'the first lookup renders');

      let [{ cache_scope: cacheScope, auth_user_id: authUserId }] =
        (await dbAdapter.execute(
          `SELECT cache_scope, auth_user_id FROM modules WHERE url = $1`,
          { bind: [`${realmURL}person.gts`] },
        )) as { cache_scope: CacheScope; auth_user_id: string }[];
      let readBatch = async () =>
        Object.keys(
          await definitionLookup.getCachedDefinitionsBatch({
            moduleUrls: [`${realmURL}person.gts`],
            cacheScope,
            authUserId,
            resolvedRealmURL: realmURL,
          }),
        ).length;
      assert.ok((await readBatch()) > 0, 'a batch read finds the entry');

      await dbAdapter.execute(
        `UPDATE modules SET builder = 'node', indexer_version = 'v1' WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      );
      assert.strictEqual(
        await readBatch(),
        0,
        'a batch read does not return the node entry',
      );
      let definition = await definitionLookup.lookupDefinition({
        module,
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        2,
        'a node entry is not served, so the lookup renders again',
      );

      let rows = (await dbAdapter.execute(
        `SELECT builder, indexer_version FROM modules WHERE url = $1 ORDER BY builder`,
        { bind: [`${realmURL}person.gts`] },
      )) as { builder: string; indexer_version: string }[];
      assert.deepEqual(
        rows,
        [
          { builder: 'node', indexer_version: 'v1' },
          { builder: 'tab', indexer_version: '' },
        ],
        'the tab entry is written beside the node entry without replacing it',
      );
    });

    test("a module's error collects only the tab builder's errors from its deps", async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let failingModule = `${realmURL}failing-card.gts`;
      let nodeDep = `${realmURL}node-dep.gts`;
      let tabDep = `${realmURL}tab-dep.gts`;
      for (let [url, builder] of [
        [nodeDep, 'node'],
        [tabDep, 'tab'],
      ]) {
        await dbAdapter.execute(
          `INSERT INTO modules (url, builder, file_alias, definitions, deps, error_doc, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ($1, $2, $3, '{}', '[]', $4, $5, $6, 'realm-auth', $7)`,
          {
            bind: [
              url,
              builder,
              trimExecutableExtension(rri(url)),
              JSON.stringify(buildModuleError(url, `${builder} dep error`)),
              Date.now(),
              realmURL,
              testUserId,
            ],
          },
        );
      }

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        {
          async prerenderVisit() {
            throw new Error('Not implemented in mock');
          },
          async runCommand() {
            throw new Error('Not implemented in mock');
          },
          async prerenderModule(args: ModulePrerenderArgs) {
            let deps = ['./node-dep.gts', './tab-dep.gts'];
            return buildModuleResponse(
              args.url,
              'FailingCard',
              deps,
              buildModuleError(args.url, 'failing-card error', deps),
            );
          },
        },
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(failingModule),
          name: 'FailingCard',
        }),
      );
      let [row] = (await dbAdapter.execute(
        `SELECT error_doc FROM modules WHERE url = $1`,
        { bind: [failingModule], coerceTypes: { error_doc: 'JSON' } },
      )) as { error_doc: ErrorEntry | null }[];
      assert.deepEqual(
        (row?.error_doc?.error.additionalErrors ?? []).map(
          (error) => error.message,
        ),
        ['tab dep error'],
        "the tab dep's error is collected and the node dep's is not",
      );
    });

    test('a module whose URL is longer than a btree index entry can be cached', async function (assert) {
      // Postgres refuses a btree entry over 2,704 bytes, which is why the key
      // holds `url_hash` and not `url`.
      let url = `${realmURL}${'a'.repeat(3000)}.gts`;
      for (let builder of ['tab', 'node']) {
        await dbAdapter.execute(
          `INSERT INTO modules (url, builder, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ($1, $2, $3, '{}', '[]', $4, $5, 'public', '')`,
          {
            bind: [
              url,
              builder,
              trimExecutableExtension(rri(url)),
              Date.now(),
              realmURL,
            ],
          },
        );
      }
      let rows = (await dbAdapter.execute(
        `SELECT builder FROM modules WHERE url = $1 ORDER BY builder`,
        { bind: [url] },
      )) as { builder: string }[];
      assert.deepEqual(
        rows.map((row) => row.builder),
        ['node', 'tab'],
      );
    });

    test('a tab entry cannot carry an indexer_version', async function (assert) {
      // Tab lookups filter on `builder` alone, so a versioned tab entry would
      // be a second tab entry for the same module.
      await assert.rejects(
        dbAdapter.execute(
          `INSERT INTO modules (url, builder, indexer_version, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ($1, 'tab', 'v1', '{}', '[]', $2, $3, 'public', '')`,
          { bind: [`${realmURL}versioned.gts`, Date.now(), realmURL] },
        ),
        /modules_tab_unversioned/,
      );
    });

    // A populate is the one moment a definition is derived from a running
    // module rather than read back from a row, so it is the one moment the
    // tab it runs in has to be holding the current bytes. Threading the
    // realm's epoch is what lets the module route decide that; a populate
    // that threads nothing renders against whatever the tab already
    // evaluated, and the definition it caches describes those bytes rather
    // than the ones on disk.
    test('a populate threads the realm loader epoch the write path minted', async function (assert) {
      // Start from a cold modules cache; see lookupDefinition above.
      await dbAdapter.execute('DELETE FROM modules');
      let epoch = await mintRealmLoaderEpoch(dbAdapter, realmURL);

      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      // De-duplicated rather than indexed: a lookup can prerender more than
      // one candidate URL for the same module, and the epoch is per realm,
      // so what matters is that no candidate went out under a stale one.
      assert.deepEqual(
        [...new Set(prerenderModuleLoaderEpochs)],
        [epoch],
        'the populate rendered under the epoch the realm currently holds',
      );

      await dbAdapter.execute('DELETE FROM modules');
      let rewriteEpoch = await mintRealmLoaderEpoch(dbAdapter, realmURL);
      prerenderModuleLoaderEpochs = [];

      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      // Read per populate, not captured once: a lookup that kept threading
      // the epoch it first saw would stop clearing tabs after the first
      // module write of a process's life.
      assert.deepEqual(
        [...new Set(prerenderModuleLoaderEpochs)],
        [rewriteEpoch],
        'the next populate picked up the epoch minted after it',
      );
    });

    test('invalidation', async function (assert) {
      // Start from a cold modules cache; see lookupDefinition above.
      await dbAdapter.execute('DELETE FROM modules');
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );

      await definitionLookup.invalidate('http://some-realm-url/person.gts');

      definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was still only called once',
      );

      await definitionLookup.invalidate(`${realmURL}person.gts`);

      definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        2,
        'prerenderModule was called a second time after invalidation',
      );
    });

    // An answer derived from definitions is kept while the generation holds
    // the value it had before the definitions were read. The generation moves
    // before an invalidation's delete, and again once it has committed: a
    // reader between the two can still read the row being removed, and what
    // it derives must not outlive the delete.
    test('the definition generation moves before and after each invalidation’s delete', async function (assert) {
      let lookup: CachingDefinitionLookup;
      let atDelete: number[] = [];
      let observed = new Proxy(dbAdapter, {
        get(target, property) {
          if (property === 'execute') {
            return async (...args: Parameters<PgAdapter['execute']>) => {
              let result = await target.execute(...args);
              if (/DELETE FROM\s+modules/i.test(args[0])) {
                atDelete.push(lookup.definitionGeneration());
              }
              return result;
            };
          }
          let value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      lookup = new CachingDefinitionLookup(
        observed,
        mockRemotePrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let invalidations: [string, () => Promise<unknown>][] = [
        ['invalidate', () => lookup.invalidate(`${realmURL}person.gts`)],
        ['clearRealmDefinitions', () => lookup.clearRealmDefinitions(realmURL)],
        ['clearAllDefinitions', () => lookup.clearAllDefinitions()],
      ];
      for (let [name, invalidation] of invalidations) {
        atDelete = [];
        let before = lookup.definitionGeneration();
        await invalidation();
        assert.true(atDelete.length > 0, `${name} deletes rows`);
        assert.true(
          atDelete[0] > before,
          `${name} moves the generation before its delete`,
        );
        assert.true(
          lookup.definitionGeneration() > atDelete[atDelete.length - 1],
          `${name} moves it again once its delete has committed`,
        );
      }
    });

    test('invalidates module cache entries without file extensions', async function (assert) {
      // Start from a cold modules cache; see lookupDefinition above.
      await dbAdapter.execute('DELETE FROM modules');
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );

      await definitionLookup.invalidate(`${realmURL}person`);

      definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');
      assert.strictEqual(
        prerenderModuleCalls,
        2,
        'prerenderModule was called a second time after extensionless invalidation',
      );
    });

    test('getCachedDefinitions forwards priority to prerenderModule', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      await definitionLookup.getCachedDefinitions(`${realmURL}person.gts`, {
        priority: 10,
      });
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );
      assert.deepEqual(
        prerenderModulePriorities,
        [10],
        'priority 10 was forwarded to prerenderModule',
      );

      // A subsequent call with a different priority on a cached entry must
      // not fire the prerenderer again — cache short-circuits.
      await definitionLookup.getCachedDefinitions(`${realmURL}person.gts`, {
        priority: 0,
      });
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'cached entry returned without re-invoking the prerenderer',
      );

      // Default-priority call (no opts) must end up at priority `undefined`
      // at the prerenderer, which the prerender server reads as 0.
      await definitionLookup.invalidate(`${realmURL}person.gts`);
      await definitionLookup.getCachedDefinitions(`${realmURL}person.gts`);
      assert.strictEqual(prerenderModuleCalls, 2);
      assert.deepEqual(
        prerenderModulePriorities,
        [10, undefined],
        'omitted priority forwards as undefined (default = 0 on the server)',
      );
    });

    test('getCachedDefinitions caches non-card modules as no-card markers', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      forceEmptyDefinitions = true;

      let first = await definitionLookup.getCachedDefinitions(
        `${realmURL}person.gts`,
      );
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'prerenderModule was called once',
      );
      assert.ok(first, 'returned a cache entry');
      assert.deepEqual(
        first?.definitions,
        {},
        'no-card module returns empty definitions',
      );

      // The empty-definitions row must persist to the modules table and be
      // treated as a valid cache hit on the next lookup — the prerenderer
      // must not fire a second time.
      let second = await definitionLookup.getCachedDefinitions(
        `${realmURL}person.gts`,
      );
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'second call short-circuited at the cache; prerenderModule still called once',
      );
      assert.deepEqual(
        second?.definitions,
        {},
        'second call returned the same empty-definitions row',
      );

      // Confirm the row really is in the database (not a transient in-memory
      // entry that survived only the in-flight dedupe window).
      let rows = await dbAdapter.execute(
        `SELECT url, definitions FROM modules WHERE resolved_realm_url = $1`,
        { bind: [realmURL] },
      );
      assert.strictEqual(
        rows.length,
        1,
        'modules table has exactly one row for the realm',
      );
      assert.deepEqual(
        (rows[0] as { definitions: Record<string, unknown> }).definitions,
        {},
        'persisted row has empty definitions',
      );
    });

    test('invalidates cached module after module update', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}person.gts`;
      let version = 1;
      let calls = 0;

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          let moduleAlias = trimExecutableExtension(rri(args.url));
          let definitionId = internalKeyFor(
            { module: rri(args.url), name: 'Person' },
            undefined,
            virtualNetwork,
          );
          return {
            id: args.url,
            status: 'ready',
            nonce: 'test-nonce',
            isShimmed: false,
            lastModified: Date.now(),
            createdAt: Date.now(),
            deps: [],
            definitions: {
              [definitionId]: {
                type: 'definition',
                moduleURL: moduleAlias,
                definition: {
                  type: 'card-def',
                  codeRef: {
                    module: rri(moduleAlias),
                    name: 'Person',
                  },
                  displayName: `Person v${version}`,
                  fields: {},
                  fieldDefs: {},
                },
                types: [],
              },
            },
          };
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let definition = await lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person v1');
      assert.strictEqual(calls, 1, 'prerenderModule called for initial lookup');

      version = 2;
      await lookup.invalidate(moduleURL);

      definition = await lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person v2');
      assert.strictEqual(
        calls,
        2,
        'prerenderModule called again after update invalidation',
      );
    });

    test('invalidates cached module after module deletion', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}deleted-card.gts`;
      let modulePresent = true;
      let calls = 0;

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          if (!modulePresent) {
            return buildModuleResponse(
              args.url,
              'DeletedCard',
              [],
              buildModuleError(args.url, 'missing deleted-card'),
            );
          }
          return buildModuleResponse(args.url, 'DeletedCard', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let definition = await lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'DeletedCard',
      });
      assert.ok(definition, 'definition is cached before deletion');
      assert.strictEqual(calls, 1, 'prerenderModule called for initial lookup');

      modulePresent = false;
      await lookup.invalidate(moduleURL);

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(moduleURL),
          name: 'DeletedCard',
        }),
        'lookup fails after module deletion invalidation',
      );
      assert.strictEqual(
        calls,
        2,
        'prerenderModule called again after deletion invalidation',
      );
    });

    test('invalidates module cache entries using dependency graph', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let deepModule = `${realmURL}deep-card.gts`;
      let middleModule = `${realmURL}middle-field.gts`;
      let leafModule = `${realmURL}leaf-field.gts`;
      let otherModule = `${realmURL}other-card.gts`;
      let deepAlias = trimExecutableExtension(rri(deepModule));
      let middleAlias = trimExecutableExtension(rri(middleModule));
      let leafAlias = trimExecutableExtension(rri(leafModule));
      let otherAlias = trimExecutableExtension(rri(otherModule));
      let calls = new Map<string, number>();

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls.set(args.url, (calls.get(args.url) ?? 0) + 1);
          switch (args.url) {
            case deepModule:
              return buildModuleResponse(args.url, 'DeepCard', [
                './middle-field.gts',
              ]);
            case middleModule:
              return buildModuleResponse(args.url, 'MiddleField', [
                './leaf-field.gts',
              ]);
            case leafModule:
              return buildModuleResponse(args.url, 'LeafField', []);
            case otherModule:
              return buildModuleResponse(args.url, 'OtherCard', []);
            default:
              throw new Error(`Unexpected module URL: ${args.url}`);
          }
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      await lookup.lookupDefinition({
        module: rri(deepModule),
        name: 'DeepCard',
      });
      await lookup.lookupDefinition({
        module: rri(middleModule),
        name: 'MiddleField',
      });
      await lookup.lookupDefinition({
        module: rri(leafModule),
        name: 'LeafField',
      });
      await lookup.lookupDefinition({
        module: rri(otherModule),
        name: 'OtherCard',
      });

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url IN ($1, $2, $3)
            OR file_alias IN ($4, $5, $6)`,
        {
          bind: [
            deepModule,
            middleModule,
            leafModule,
            deepAlias,
            middleAlias,
            leafAlias,
          ],
        },
      )) as { url: string }[];
      assert.strictEqual(rows.length, 3, 'module cache entries created');

      await lookup.invalidate(leafModule);

      rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url IN ($1, $2, $3)
            OR file_alias IN ($4, $5, $6)`,
        {
          bind: [
            deepModule,
            middleModule,
            leafModule,
            deepAlias,
            middleAlias,
            leafAlias,
          ],
        },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        0,
        'leaf invalidation clears dependent module cache entries',
      );

      rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url = $1 OR file_alias = $2`,
        {
          bind: [otherModule, otherAlias],
        },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        1,
        'unrelated module remains cached after invalidation',
      );

      await lookup.lookupDefinition({
        module: rri(deepModule),
        name: 'DeepCard',
      });
      assert.strictEqual(
        calls.get(deepModule),
        2,
        'deep module was re-prerendered after invalidation',
      );
    });

    test('invalidates module cache entries for branching dependency graph', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let blogAppModule = `${realmURL}blog-app.gts`;
      let authorModule = `${realmURL}author.gts`;
      let blogCategoryModule = `${realmURL}blog-category.gts`;
      let blogPostModule = `${realmURL}blog-post.gts`;
      let otherModule = `${realmURL}other-card.gts`;

      let blogAppAlias = trimExecutableExtension(rri(blogAppModule));
      let authorAlias = trimExecutableExtension(rri(authorModule));
      let blogCategoryAlias = trimExecutableExtension(rri(blogCategoryModule));
      let blogPostAlias = trimExecutableExtension(rri(blogPostModule));
      let otherAlias = trimExecutableExtension(rri(otherModule));

      let calls = new Map<string, number>();
      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls.set(args.url, (calls.get(args.url) ?? 0) + 1);
          switch (args.url) {
            case blogAppModule:
              return buildModuleResponse(args.url, 'BlogApp', []);
            case authorModule:
              return buildModuleResponse(args.url, 'Author', [
                './blog-app.gts',
              ]);
            case blogCategoryModule:
              return buildModuleResponse(args.url, 'BlogCategory', [
                './blog-app.gts',
              ]);
            case blogPostModule:
              return buildModuleResponse(args.url, 'BlogPost', [
                './author.gts',
                './blog-app.gts',
              ]);
            case otherModule:
              return buildModuleResponse(args.url, 'OtherCard', []);
            default:
              throw new Error(`Unexpected module URL: ${args.url}`);
          }
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      await lookup.lookupDefinition({
        module: rri(blogAppModule),
        name: 'BlogApp',
      });
      await lookup.lookupDefinition({
        module: rri(authorModule),
        name: 'Author',
      });
      await lookup.lookupDefinition({
        module: rri(blogCategoryModule),
        name: 'BlogCategory',
      });
      await lookup.lookupDefinition({
        module: rri(blogPostModule),
        name: 'BlogPost',
      });
      await lookup.lookupDefinition({
        module: rri(otherModule),
        name: 'OtherCard',
      });

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url IN ($1, $2, $3, $4, $5)
            OR file_alias IN ($6, $7, $8, $9, $10)`,
        {
          bind: [
            blogAppModule,
            authorModule,
            blogCategoryModule,
            blogPostModule,
            otherModule,
            blogAppAlias,
            authorAlias,
            blogCategoryAlias,
            blogPostAlias,
            otherAlias,
          ],
        },
      )) as { url: string }[];
      assert.strictEqual(rows.length, 5, 'module cache entries created');

      await lookup.invalidate(blogAppModule);

      rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url IN ($1, $2, $3, $4)
            OR file_alias IN ($5, $6, $7, $8)`,
        {
          bind: [
            blogAppModule,
            authorModule,
            blogCategoryModule,
            blogPostModule,
            blogAppAlias,
            authorAlias,
            blogCategoryAlias,
            blogPostAlias,
          ],
        },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        0,
        'blog-app invalidation clears dependent module cache entries',
      );

      rows = (await dbAdapter.execute(
        `SELECT url FROM modules
         WHERE url = $1 OR file_alias = $2`,
        {
          bind: [otherModule, otherAlias],
        },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        1,
        'unrelated module remains cached after branching invalidation',
      );

      await lookup.lookupDefinition({
        module: rri(blogPostModule),
        name: 'BlogPost',
      });
      assert.strictEqual(
        calls.get(blogPostModule),
        2,
        'blog-post module was re-prerendered after invalidation',
      );
    });

    // Invalidation depends only on the `deps` each cached entry records, and
    // follows them among the entries of the builder that recorded them. The rows here are written straight
    // into the modules table and the lookup's prerenderer refuses every call,
    // so nothing but the recorded deps can drive the fan-out.
    test('invalidation follows the deps each builder’s entries record, and leaves the other’s alone', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        {
          async prerenderVisit() {
            throw new Error('Not implemented in mock');
          },
          async runCommand() {
            throw new Error('Not implemented in mock');
          },
          async prerenderModule(args: ModulePrerenderArgs) {
            throw new Error(`Unexpected module render: ${args.url}`);
          },
        },
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // `leaf` itself has no cached entry: only the entries naming it matter.
      let leafAlias = trimExecutableExtension(rri(`${realmURL}leaf-field.gts`));
      let directModule = `${realmURL}direct-card.gts`;
      let transitiveModule = `${realmURL}transitive-card.gts`;
      let unrecordedModule = `${realmURL}unrecorded-card.gts`;
      let directAlias = trimExecutableExtension(rri(directModule));

      // The unrecorded entry's definition refers to `leaf` through a field,
      // and its one recorded dep shares `leaf`'s alias as a prefix, but no dep
      // names `leaf` itself.
      let unrecordedDefinition = buildDefinition(
        unrecordedModule,
        'Unrecorded',
      );
      if (unrecordedDefinition.type !== 'definition') {
        throw new Error('expected buildDefinition to build a definition');
      }
      unrecordedDefinition.definition.fields = { leaf: 'f0' };
      unrecordedDefinition.definition.fieldDefs = {
        f0: {
          type: 'contains',
          isPrimitive: false,
          isComputed: false,
          fieldOrCard: { module: rri(leafAlias), name: 'LeafField' },
          serializerName: undefined,
        },
      };

      // The node builder's entry for `crossed` names `leaf`, and the tab's
      // doesn't. Nor does the tab's entry for the module that uses `crossed`.
      let crossedModule = `${realmURL}crossed-card.gts`;
      let crossedAlias = trimExecutableExtension(rri(crossedModule));
      let crossedUserModule = `${realmURL}crossed-user-card.gts`;
      let entries: {
        url: string;
        builder: 'tab' | 'node';
        deps: string[];
        definitions: object;
      }[] = [
        ...(['tab', 'node'] as const).flatMap((builder) => [
          {
            url: directModule,
            builder,
            deps: [leafAlias],
            definitions: {},
          },
          {
            url: transitiveModule,
            builder,
            deps: [directAlias],
            definitions: {},
          },
          {
            url: crossedModule,
            builder,
            deps: builder === 'node' ? [leafAlias] : [],
            definitions: {},
          },
        ]),
        {
          url: crossedUserModule,
          builder: 'tab',
          deps: [crossedAlias],
          definitions: {},
        },
        {
          url: unrecordedModule,
          builder: 'tab',
          deps: [
            trimExecutableExtension(rri(`${realmURL}leaf-field-helpers.gts`)),
          ],
          definitions: {
            [`${trimExecutableExtension(rri(unrecordedModule))}/Unrecorded`]:
              unrecordedDefinition,
          },
        },
      ];
      for (let { url, builder, deps, definitions } of entries) {
        await dbAdapter.execute(
          `INSERT INTO modules (url, builder, file_alias, definitions, deps, created_at, resolved_realm_url, cache_scope, auth_user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'realm-auth', $8)`,
          {
            bind: [
              url,
              builder,
              trimExecutableExtension(rri(url)),
              JSON.stringify(definitions),
              JSON.stringify(deps),
              Date.now(),
              realmURL,
              testUserId,
            ],
          },
        );
      }

      let invalidated = await lookup.invalidate(`${realmURL}leaf-field.gts`);

      let remaining = (
        (await dbAdapter.execute(
          `SELECT url, builder FROM modules WHERE resolved_realm_url = $1 ORDER BY url, builder`,
          { bind: [realmURL] },
        )) as { url: string; builder: string }[]
      ).map(({ url, builder }) => `${builder} ${url}`);
      assert.deepEqual(
        remaining,
        [crossedModule, crossedUserModule, unrecordedModule].map(
          (url) => `tab ${url}`,
        ),
        'entries whose recorded deps reach leaf, directly or through another entry of the same builder, are removed and the rest stay',
      );
      assert.deepEqual(
        [directModule, transitiveModule, unrecordedModule].map((url) =>
          invalidated.includes(url),
        ),
        [true, true, false],
        'invalidate reports the entries reached through recorded deps, and not the one that refers to leaf only in its definitions',
      );
    });

    test('propagates module errors to dependents and recovers after missing modules are added', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let deepModule = `${realmURL}deep-card.gts`;
      let middleModule = `${realmURL}middle-field.gts`;
      let leafModule = `${realmURL}leaf-field.gts`;
      let state = {
        deep: false,
        middle: false,
        leaf: false,
      };

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          switch (args.url) {
            case deepModule: {
              if (!state.deep) {
                return buildModuleResponse(
                  args.url,
                  'DeepCard',
                  [],
                  buildModuleError(args.url, 'missing deep-card'),
                );
              }
              if (!state.middle || !state.leaf) {
                return buildModuleResponse(
                  args.url,
                  'DeepCard',
                  ['./middle-field.gts'],
                  buildModuleError(args.url, 'missing middle-field', [
                    './middle-field.gts',
                  ]),
                );
              }
              return buildModuleResponse(args.url, 'DeepCard', [
                './middle-field.gts',
              ]);
            }
            case middleModule: {
              if (!state.middle) {
                return buildModuleResponse(
                  args.url,
                  'MiddleField',
                  [],
                  buildModuleError(args.url, 'missing middle-field', [
                    './leaf-field.gts',
                  ]),
                );
              }
              if (!state.leaf) {
                return buildModuleResponse(
                  args.url,
                  'MiddleField',
                  ['./leaf-field.gts'],
                  buildModuleError(args.url, 'missing leaf-field', [
                    './leaf-field.gts',
                  ]),
                );
              }
              return buildModuleResponse(args.url, 'MiddleField', [
                './leaf-field.gts',
              ]);
            }
            case leafModule: {
              if (!state.leaf) {
                return buildModuleResponse(
                  args.url,
                  'LeafField',
                  [],
                  buildModuleError(args.url, 'missing leaf-field'),
                );
              }
              return buildModuleResponse(args.url, 'LeafField', []);
            }
            default:
              throw new Error(`Unexpected module URL: ${args.url}`);
          }
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(deepModule),
          name: 'DeepCard',
        }),
        'deep-card errors when missing',
      );

      state.deep = true;
      await lookup.invalidate(deepModule);

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(middleModule),
          name: 'MiddleField',
        }),
        'middle-field errors when missing',
      );
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(deepModule),
          name: 'DeepCard',
        }),
        'deep-card errors when middle-field is missing',
      );

      let rows = (await dbAdapter.execute(
        `SELECT error_doc FROM modules WHERE url = $1`,
        {
          bind: [deepModule],
          coerceTypes: { error_doc: 'JSON' },
        },
      )) as { error_doc: ErrorEntry | null }[];
      let deepError = rows[0]?.error_doc;
      assert.strictEqual(
        deepError?.type,
        'module-error',
        'deep-card error is stored in cache',
      );
      if (deepError?.error) {
        let additionalErrors = Array.isArray(deepError.error.additionalErrors)
          ? deepError.error.additionalErrors
          : [];
        assert.ok(
          additionalErrors.some((error) =>
            String(error.message ?? '').includes('middle-field'),
          ),
          'middle-field error details are included in dependency errors',
        );
      }

      state.middle = true;
      await lookup.invalidate(middleModule);

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(leafModule),
          name: 'LeafField',
        }),
        'leaf-field errors when missing',
      );
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(middleModule),
          name: 'MiddleField',
        }),
        'middle-field errors when leaf-field is missing',
      );
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(deepModule),
          name: 'DeepCard',
        }),
        'deep-card errors when leaf-field is missing',
      );

      rows = (await dbAdapter.execute(
        `SELECT error_doc FROM modules WHERE url = $1`,
        {
          bind: [deepModule],
          coerceTypes: { error_doc: 'JSON' },
        },
      )) as { error_doc: ErrorEntry | null }[];
      deepError = rows[0]?.error_doc;
      if (deepError?.error) {
        let additionalErrors = Array.isArray(deepError.error.additionalErrors)
          ? deepError.error.additionalErrors
          : [];
        assert.ok(
          additionalErrors.some((error) =>
            String(error.message ?? '').includes('leaf-field'),
          ),
          'leaf-field error details are included in dependency errors',
        );
      }

      state.leaf = true;
      await lookup.invalidate(leafModule);

      await lookup.lookupDefinition({
        module: rri(leafModule),
        name: 'LeafField',
      });
      await lookup.lookupDefinition({
        module: rri(middleModule),
        name: 'MiddleField',
      });
      await lookup.lookupDefinition({
        module: rri(deepModule),
        name: 'DeepCard',
      });

      let sqlNullRows = (await dbAdapter.execute(
        `SELECT error_doc IS NULL AS is_sql_null
         FROM modules
         WHERE url = $1`,
        { bind: [deepModule] },
      )) as { is_sql_null: boolean }[];
      assert.true(
        sqlNullRows[0]?.is_sql_null,
        'deep-card error_doc is SQL NULL after recovery',
      );
    });

    test('uses public cache scope when realm is public', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      await dbAdapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner) VALUES ($1, '*', true, false, false)`,
        { bind: [realmURL] },
      );

      // rebuild definition lookup to clear cached visibility
      definitionLookup = new CachingDefinitionLookup(
        dbAdapter,
        mockRemotePrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      definitionLookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          // after inserting '*' the realm is public
          return 'public';
        },
      });

      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      let rows = (await dbAdapter.execute(
        `SELECT cache_scope, auth_user_id FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { cache_scope: string; auth_user_id: string }[];

      assert.strictEqual(rows[0]?.cache_scope, 'public');
      assert.strictEqual(rows[0]?.auth_user_id, '');
    });

    test('uses realm-auth cache scope when realm is private on the same server', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      let rows = (await dbAdapter.execute(
        `SELECT cache_scope, auth_user_id FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { cache_scope: string; auth_user_id: string }[];

      assert.strictEqual(rows[0]?.cache_scope, 'realm-auth');
      assert.strictEqual(rows[0]?.auth_user_id, testUserId);
    });

    test('uses public cache scope when requesting a public realm on another server', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let remoteRealmURL = 'http://remote-realm/';
      let remoteModuleURL = `${remoteRealmURL}person.gts`;

      let handler = async (request: Request) => {
        if (request.method === 'HEAD' && request.url === remoteModuleURL) {
          return new Response(null, {
            status: 200,
            headers: {
              'x-boxel-realm-public-readable': 'true',
              'x-boxel-realm-url': remoteRealmURL,
            },
          });
        }
        return null;
      };
      virtualNetwork.mount(handler);

      try {
        let scopedLookup = definitionLookup.forRealm({
          url: realmURL,
          async getRealmOwnerUserId() {
            return testUserId;
          },
          async visibility() {
            return 'private';
          },
        });

        await scopedLookup.lookupDefinition({
          module: rri(remoteModuleURL),
          name: 'Person',
        });

        let rows = (await dbAdapter.execute(
          `SELECT cache_scope, auth_user_id FROM modules WHERE url = $1`,
          { bind: [remoteModuleURL] },
        )) as { cache_scope: string; auth_user_id: string }[];

        assert.strictEqual(rows[0]?.cache_scope, 'public');
        assert.strictEqual(rows[0]?.auth_user_id, '');
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('uses realm-auth cache scope when requesting a private realm on another server', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let remoteRealmURL = 'http://private-remote-realm/';
      let remoteModuleURL = `${remoteRealmURL}person.gts`;
      let requestingUserId = '@other-user:localhost';

      let handler = async (request: Request) => {
        if (request.method === 'HEAD' && request.url === remoteModuleURL) {
          return new Response(null, {
            status: 200,
            headers: {
              'x-boxel-realm-public-readable': 'false',
              'x-boxel-realm-url': remoteRealmURL,
            },
          });
        }
        return null;
      };
      virtualNetwork.mount(handler);

      try {
        let scopedLookup = definitionLookup.forRealm({
          url: realmURL,
          async getRealmOwnerUserId() {
            return requestingUserId;
          },
          async visibility() {
            return 'private';
          },
        });

        await scopedLookup.lookupDefinition({
          module: rri(remoteModuleURL),
          name: 'Person',
        });

        let rows = (await dbAdapter.execute(
          `SELECT cache_scope, auth_user_id FROM modules WHERE url = $1`,
          { bind: [remoteModuleURL] },
        )) as { cache_scope: string; auth_user_id: string }[];

        assert.strictEqual(rows[0]?.cache_scope, 'realm-auth');
        assert.strictEqual(rows[0]?.auth_user_id, requestingUserId);
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('re-prerenders when cached error entry expires', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}transient-error.gts`;
      let calls = 0;
      let shouldError = true;

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          if (shouldError) {
            return buildModuleResponse(args.url, 'TransientError', [], {
              type: 'module-error',
              error: {
                id: args.url,
                message: 'transient prerender failure',
                status: 500,
                title: 'Render timeout',
                deps: [],
                additionalErrors: null,
              },
            });
          }
          return buildModuleResponse(args.url, 'TransientError', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // 1. First lookup caches the error
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(moduleURL),
          name: 'TransientError',
        }),
        (e: any) => isTransientDefinitionLookupError(e),
        'lookup fails with cached error, as a transient failure',
      );
      assert.strictEqual(calls, 1, 'prerenderModule called once');

      // 2. Error is fresh (within TTL) — should still be served from cache
      shouldError = false;
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(moduleURL),
          name: 'TransientError',
        }),
        (e: any) => isTransientDefinitionLookupError(e),
        'lookup still fails with fresh cached error',
      );
      assert.strictEqual(
        calls,
        1,
        'prerenderModule not called again — error is still fresh',
      );

      // 3. Backdate created_at to simulate expired error
      await dbAdapter.execute(
        `UPDATE modules SET created_at = $1 WHERE url = $2`,
        { bind: [Date.now() - 60_000, moduleURL] },
      );

      // 4. Now the stale error should trigger a re-prerender which succeeds
      let definition = await lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'TransientError',
      });
      assert.ok(
        definition,
        'lookup succeeds after stale error is re-prerendered',
      );
      assert.strictEqual(definition?.displayName, 'TransientError');
      assert.strictEqual(
        calls,
        2,
        'prerenderModule called again after error TTL expired',
      );

      // 5. Subsequent lookups should use the now-healthy cache
      definition = await lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'TransientError',
      });
      assert.ok(definition, 'lookup succeeds from healthy cache');
      assert.strictEqual(
        calls,
        2,
        'prerenderModule not called again — healthy entry is cached',
      );
    });

    // A lookup over a module whose prerender answers per `outcome()`: a render
    // timeout, a fetch dropped by the network, an ordinary module error, or the
    // definition.
    function lookupOver(
      outcome: () => 'timeout' | 'dropped' | 'error' | 'ok',
      onPrerender: () => void,
    ) {
      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          onPrerender();
          let kind = outcome();
          if (kind === 'ok') {
            return buildModuleResponse(args.url, 'Flaky', []);
          }
          return buildModuleResponse(args.url, 'Flaky', [], {
            type: 'module-error',
            error: {
              id: args.url,
              ...(kind === 'timeout'
                ? {
                    message: 'Render timeout after 30000ms',
                    status: 504,
                    title: 'Render timeout',
                  }
                : {
                    message: 'module threw while loading',
                    status: 500,
                    title: 'Module error',
                    ...(kind === 'dropped'
                      ? { message: 'Failed to fetch', gatewayFailure: true }
                      : {}),
                  }),
              deps: [],
              additionalErrors: null,
            },
          });
        },
      };
      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });
      return lookup;
    }

    async function ageModuleRow(moduleURL: string, ms: number) {
      await dbAdapter.execute(
        `UPDATE modules SET created_at = $1 WHERE url = $2`,
        { bind: [Date.now() - ms, moduleURL] },
      );
    }

    async function consecutiveTransientFailures(moduleURL: string) {
      let [row] = (await dbAdapter.execute(
        `SELECT error_doc FROM modules WHERE url = $1`,
        { bind: [moduleURL] },
      )) as { error_doc: ErrorEntry | string | null }[];
      let errorDoc =
        typeof row?.error_doc === 'string'
          ? (JSON.parse(row.error_doc) as ErrorEntry)
          : row?.error_doc;
      return errorDoc?.error.consecutiveTransientFailures;
    }

    test('a timed-out module is rendered again after the retry interval, an ordinary module error only after the error TTL', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let moduleURL = `${realmURL}flaky.gts`;
      let ref = { module: rri(moduleURL), name: 'Flaky' };
      let kind: 'timeout' | 'error' | 'ok' = 'timeout';
      let calls = 0;
      let lookup = lookupOver(
        () => kind,
        () => calls++,
      );

      await assert.rejects(
        lookup.lookupDefinition(ref),
        (e: any) => isTransientDefinitionLookupError(e),
        'the timeout is a transient failure',
      );
      // Older than the 5 s a refused caller is told to wait, younger than the
      // 30 s error TTL.
      await ageModuleRow(moduleURL, 6_000);
      kind = 'error';
      await assert.rejects(
        lookup.lookupDefinition(ref),
        (e: any) =>
          isFilterRefersToNonexistentTypeError(e) &&
          !isTransientDefinitionLookupError(e),
        'the timeout row expired and the module was rendered again',
      );
      assert.strictEqual(calls, 2, 'rendered again after the retry interval');

      await ageModuleRow(moduleURL, 6_000);
      kind = 'ok';
      await assert.rejects(
        lookup.lookupDefinition(ref),
        (e: any) => isFilterRefersToNonexistentTypeError(e),
        'an ordinary module error is still fresh after the retry interval',
      );
      assert.strictEqual(calls, 2, 'not rendered again within the error TTL');

      await ageModuleRow(moduleURL, 31_000);
      let definition = await lookup.lookupDefinition(ref);
      assert.strictEqual(definition.displayName, 'Flaky');
      assert.strictEqual(calls, 3, 'rendered again after the error TTL');
    });

    test('a module whose fetch the network dropped is rendered again after the retry interval', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let moduleURL = `${realmURL}flaky.gts`;
      let ref = { module: rri(moduleURL), name: 'Flaky' };
      let kind: 'dropped' | 'ok' = 'dropped';
      let lookup = lookupOver(
        () => kind,
        () => {},
      );

      await assert.rejects(
        lookup.lookupDefinition(ref),
        (e: any) => isTransientDefinitionLookupError(e),
        'the lookup does not report the type as nonexistent',
      );
      // Older than the 5 s a refused caller is told to wait, younger than the
      // 30 s error TTL.
      await ageModuleRow(moduleURL, 6_000);
      kind = 'ok';
      let definition = await lookup.lookupDefinition(ref);
      assert.strictEqual(definition.displayName, 'Flaky');
    });

    test('a module whose renders keep timing out stops being transient past the limit', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let moduleURL = `${realmURL}flaky.gts`;
      let ref = { module: rri(moduleURL), name: 'Flaky' };
      let calls = 0;
      let lookup = lookupOver(
        () => 'timeout',
        () => calls++,
      );

      for (let n = 1; n <= TRANSIENT_MODULE_FAILURE_LIMIT; n++) {
        await assert.rejects(
          lookup.lookupDefinition(ref),
          (e: any) => isTransientDefinitionLookupError(e),
          `timeout ${n} is a transient failure`,
        );
        assert.strictEqual(
          await consecutiveTransientFailures(moduleURL),
          n,
          `the row counts ${n} timeouts in a row`,
        );
        await ageModuleRow(moduleURL, 6_000);
      }

      await assert.rejects(
        lookup.lookupDefinition(ref),
        (e: any) =>
          isFilterRefersToNonexistentTypeError(e) &&
          !isTransientDefinitionLookupError(e),
        'the timeout past the limit is an ordinary failure',
      );
      assert.strictEqual(calls, TRANSIENT_MODULE_FAILURE_LIMIT + 1);

      await ageModuleRow(moduleURL, 6_000);
      await assert.rejects(lookup.lookupDefinition(ref));
      assert.strictEqual(
        calls,
        TRANSIENT_MODULE_FAILURE_LIMIT + 1,
        'past the limit the row lasts the error TTL, so the module is not rendered again after the retry interval',
      );
    });

    test('a module error of another kind between timeouts starts the count again', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');
      let moduleURL = `${realmURL}flaky.gts`;
      let ref = { module: rri(moduleURL), name: 'Flaky' };
      let kind: 'timeout' | 'error' | 'ok' = 'timeout';
      let lookup = lookupOver(
        () => kind,
        () => {},
      );

      await assert.rejects(lookup.lookupDefinition(ref));
      await ageModuleRow(moduleURL, 6_000);
      await assert.rejects(lookup.lookupDefinition(ref));
      assert.strictEqual(await consecutiveTransientFailures(moduleURL), 2);

      kind = 'error';
      await ageModuleRow(moduleURL, 6_000);
      await assert.rejects(lookup.lookupDefinition(ref));
      assert.strictEqual(
        await consecutiveTransientFailures(moduleURL),
        undefined,
        'an ordinary module error carries no count',
      );

      kind = 'timeout';
      await ageModuleRow(moduleURL, 31_000);
      await assert.rejects(lookup.lookupDefinition(ref), (e: any) =>
        isTransientDefinitionLookupError(e),
      );
      assert.strictEqual(
        await consecutiveTransientFailures(moduleURL),
        1,
        'the next timeout starts a new count',
      );
    });

    test('coalesces concurrent lookups of the same module into one prerender call', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}coalesce-same.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          return buildModuleResponse(args.url, 'CoalesceSame', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let p1 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceSame',
      });
      let p2 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceSame',
      });
      let p3 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceSame',
      });

      // Yield to the event loop so all three calls drain through the
      // buildLookupContext awaits and reach the in-flight gate before we
      // release it. setTimeout(0) crosses the macrotask boundary, which
      // drains every pending microtask — more reliable than a single
      // `await Promise.resolve()` when there are several chained awaits.
      await new Promise((resolve) => setTimeout(resolve, 0));

      releaseGate();
      let [d1, d2, d3] = await Promise.all([p1, p2, p3]);

      assert.strictEqual(
        calls,
        1,
        'prerenderModule called once for three concurrent same-module lookups',
      );
      assert.strictEqual(d1?.displayName, 'CoalesceSame');
      assert.strictEqual(d2?.displayName, 'CoalesceSame');
      assert.strictEqual(d3?.displayName, 'CoalesceSame');
    });

    test('does not coalesce concurrent lookups of different modules', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleA = `${realmURL}coalesce-a.gts`;
      let moduleB = `${realmURL}coalesce-b.gts`;
      let calls = new Map<string, number>();
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls.set(args.url, (calls.get(args.url) ?? 0) + 1);
          await gate;
          let name = args.url === moduleA ? 'CoalesceA' : 'CoalesceB';
          return buildModuleResponse(args.url, name, []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let pA = lookup.lookupDefinition({
        module: rri(moduleA),
        name: 'CoalesceA',
      });
      let pB = lookup.lookupDefinition({
        module: rri(moduleB),
        name: 'CoalesceB',
      });

      await new Promise((resolve) => setTimeout(resolve, 0));

      releaseGate();
      let [dA, dB] = await Promise.all([pA, pB]);

      assert.strictEqual(
        calls.get(moduleA),
        1,
        'prerenderModule called once for module A',
      );
      assert.strictEqual(
        calls.get(moduleB),
        1,
        'prerenderModule called once for module B',
      );
      assert.strictEqual(dA?.displayName, 'CoalesceA');
      assert.strictEqual(dB?.displayName, 'CoalesceB');
    });

    test('shares errored prerender result with concurrent waiters and releases in-flight slot on rejection', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}coalesce-error.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          return buildModuleResponse(args.url, 'CoalesceError', [], {
            type: 'module-error',
            error: {
              id: args.url,
              message: 'simulated prerender failure',
              status: 500,
              title: 'Render error',
              deps: [],
              additionalErrors: null,
            },
          });
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let p1 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceError',
      });
      let p2 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceError',
      });
      let p3 = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceError',
      });

      await new Promise((resolve) => setTimeout(resolve, 0));

      releaseGate();
      let results = await Promise.allSettled([p1, p2, p3]);

      assert.strictEqual(
        calls,
        1,
        'prerenderModule called once for three concurrent erroring lookups',
      );
      for (let result of results) {
        assert.strictEqual(
          result.status,
          'rejected',
          'all concurrent waiters receive the shared rejection',
        );
      }

      // The error row is persisted with a fresh timestamp, so a follow-up
      // lookup should be served from the cache without re-invoking prerender.
      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(moduleURL),
          name: 'CoalesceError',
        }),
        /nonexistent type/,
      );
      assert.strictEqual(
        calls,
        1,
        'follow-up lookup after settle hits cached error without a new prerender',
      );

      // Backdate the cached error past the TTL to simulate a stale error.
      // The in-flight slot must have been released for the next call to form
      // a fresh prerender gate rather than awaiting the already-settled
      // in-flight promise and returning its rejection.
      await dbAdapter.execute(
        `UPDATE modules SET created_at = $1 WHERE url = $2`,
        { bind: [Date.now() - 60_000, moduleURL] },
      );

      await assert.rejects(
        lookup.lookupDefinition({
          module: rri(moduleURL),
          name: 'CoalesceError',
        }),
        /nonexistent type/,
      );
      assert.strictEqual(
        calls,
        2,
        'stale cached error triggers a fresh prerender — in-flight slot was released after prior failure',
      );
    });

    test('invalidate drops in-flight entries so post-invalidation lookups do not join the stale promise', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}coalesce-invalidate.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          let version = calls;
          await gate;
          let definitionId = internalKeyFor(
            { module: rri(args.url), name: 'CoalesceInvalidate' },
            undefined,
            virtualNetwork,
          );
          let moduleAlias = trimExecutableExtension(rri(args.url));
          return {
            id: args.url,
            status: 'ready',
            nonce: 'test-nonce',
            isShimmed: false,
            lastModified: Date.now(),
            createdAt: Date.now(),
            deps: [],
            definitions: {
              [definitionId]: {
                type: 'definition',
                moduleURL: moduleAlias,
                definition: {
                  type: 'card-def',
                  codeRef: {
                    module: rri(moduleAlias),
                    name: 'CoalesceInvalidate',
                  },
                  displayName: `CoalesceInvalidate v${version}`,
                  fields: {},
                  fieldDefs: {},
                },
                types: [],
              },
            },
          };
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // Caller A starts the prerender and parks at the gate.
      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceInvalidate',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Invalidate while A is still in flight; this must drop the in-flight
      // slot so caller B doesn't piggyback on A's pre-invalidation promise.
      await lookup.invalidate(moduleURL);

      let pB = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'CoalesceInvalidate',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      releaseGate();
      let [resultA, resultB] = await Promise.allSettled([pA, pB]);

      assert.strictEqual(
        calls,
        2,
        'invalidate dropped the in-flight entry so caller B triggered its own prerender',
      );
      // A's pre-invalidation prerender result (v1) is discarded at persist
      // time rather than served back. After discarding it, A falls back to
      // readFromDatabaseCache, and the row that read finds depends on a race
      // with caller B's fresh persist: releaseGate() unparks both callers at
      // once, so A's
      // fallback SELECT and B's INSERT of v2 settle in nondeterministic
      // order —
      //   - B's v2 not yet persisted when A reads -> A misses -> A rejects.
      //   - B's v2 already persisted              -> A returns v2.
      // Either way the invariant holds: A never serves its own stale v1.
      // (Asserting strictly 'rejected' picks one race winner and flakes when
      // B's INSERT lands before A's SELECT.)
      assert.strictEqual(resultB.status, 'fulfilled');
      if (resultB.status === 'fulfilled') {
        assert.strictEqual(resultB.value?.displayName, 'CoalesceInvalidate v2');
      }
      if (resultA.status === 'fulfilled') {
        assert.strictEqual(
          resultA.value?.displayName,
          'CoalesceInvalidate v2',
          "A discarded its stale v1 and fell back to B's freshly-persisted v2 (benign race: B persisted before A read)",
        );
      } else {
        assert.strictEqual(
          resultA.status,
          'rejected',
          'A discarded its stale v1 and its DB fallback missed (benign race: A read before B persisted)',
        );
      }
    });

    test("a peer's invalidation drops in-flight populates, so a caller arriving after it does not inherit a discarded result", async function (assert) {
      // A peer realm-server's invalidation reaches this process as a NOTIFY
      // that ModuleCacheInvalidationListener replays by calling
      // bumpModuleGeneration. That has to drop in-flight populates the same
      // way the in-process invalidate() does. If it only bumped, caller B
      // below would coalesce onto A's pre-invalidation populate, receive the
      // result the generation guard discards, and — its own snapshot already
      // carrying the peer's bump — read that empty answer as "no such type"
      // instead of as a race worth re-running. For a card write serializing
      // against this module, that is a spurious 500.
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}peer-invalidation-inflight.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          if (calls === 1) {
            await gate;
          }
          return buildModuleResponse(args.url, 'PeerInvalidation', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'PeerInvalidation',
      });
      pA.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(calls, 1, 'A started the only populate so far');

      // Exactly what the listener does on a peer's NOTIFY — no DB delete
      // here, because the peer already ran it.
      lookup.bumpModuleGeneration(realmURL, moduleURL);

      let pB = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'PeerInvalidation',
      });
      pB.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        calls,
        2,
        "B started its own populate — the peer's bump dropped A's in-flight entry",
      );

      releaseGate();
      let [rA, rB] = await Promise.allSettled([pA, pB]);
      assert.strictEqual(
        rB.status,
        'fulfilled',
        'B resolves rather than reporting a readable module as a nonexistent type',
      );
      assert.strictEqual(
        rA.status,
        'fulfilled',
        'A re-runs its discarded populate and resolves too',
      );
    });

    test('in one read scope, a lookup that starts after an invalidation does not join a populate that started before it', async function (assert) {
      // A read scope keeps the read of a module for its later lookups. A
      // populate that started before an invalidation is discarded, and its
      // empty answer reads as a module with no definition. Lookup B below
      // starts after the invalidation, so it has to read the module itself.
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}read-scope-invalidation.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          if (calls === 1) {
            await gate;
          }
          return buildModuleResponse(args.url, 'ReadScopeInvalidation', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });
      let readScope = new DefinitionReadScope();
      let codeRef = { module: rri(moduleURL), name: 'ReadScopeInvalidation' };

      let pA = lookup.lookupDefinition(codeRef, { readScope });
      pA.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(calls, 1, 'A started the only populate so far');

      lookup.bumpModuleGeneration(realmURL, moduleURL);

      let pB = lookup.lookupDefinition(codeRef, { readScope });
      pB.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        calls,
        2,
        "B started its own populate, not A's in the read scope",
      );

      releaseGate();
      let [rA, rB] = await Promise.allSettled([pA, pB]);
      assert.strictEqual(
        rB.status,
        'fulfilled',
        'B resolves rather than reporting a readable module as a nonexistent type',
      );
      assert.strictEqual(
        rA.status,
        'fulfilled',
        'A reads the module again after its populate is discarded',
      );
    });

    test('in-flight prerender result is dropped when invalidate runs concurrently', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}stale-persist-invalidate.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          // Only the first prerender parks; the retry after the discard
          // runs straight through. `deps` tags which call produced a row,
          // so the assertions below can tell the discarded pre-invalidate
          // result apart from the post-invalidate one.
          if (calls === 1) {
            await gate;
            return buildModuleResponse(args.url, 'StalePersist', [
              'pre-invalidate',
            ]);
          }
          return buildModuleResponse(args.url, 'StalePersist', [
            'post-invalidate',
          ]);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // Caller A starts the prerender and parks at the gate.
      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'StalePersist',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Invalidate while A is mid-prerender.
      await lookup.invalidate(moduleURL);

      // Release A's prerender. Without the generation guard, A would
      // INSERT ... ON CONFLICT DO UPDATE and re-create the row that
      // invalidate just deleted.
      releaseGate();
      let result = await Promise.allSettled([pA]);
      // The module is on disk, so the invalidation means "re-derive it", not
      // "it does not exist". A re-populates under the post-invalidate
      // generation and answers from that.
      assert.strictEqual(
        result[0].status,
        'fulfilled',
        'A resolves from a populate that ran after the invalidation',
      );
      assert.strictEqual(
        calls,
        2,
        'the discarded populate was re-run exactly once',
      );

      let rows = (await dbAdapter.execute(
        `SELECT deps FROM modules WHERE url = $1`,
        { bind: [moduleURL] },
      )) as { deps: string[] | string }[];
      assert.strictEqual(rows.length, 1, 'exactly one row for the module');
      let deps =
        typeof rows[0].deps === 'string'
          ? (JSON.parse(rows[0].deps) as string[])
          : rows[0].deps;
      // deps are persisted resolved against the realm.
      assert.deepEqual(
        deps,
        [`${realmURL}post-invalidate`],
        'invalidate is honored — the row came from the post-invalidate populate, not the discarded one',
      );
    });

    test('in-flight prerender result is dropped when clearRealmDefinitions runs concurrently', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}stale-persist-clear-realm.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          return buildModuleResponse(args.url, 'StalePersistClearRealm', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'StalePersistClearRealm',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      await lookup.clearRealmDefinitions(realmURL);

      releaseGate();
      let result = await Promise.allSettled([pA]);
      assert.strictEqual(
        result[0].status,
        'rejected',
        'A rejects after clearRealmDefinitions leaves an empty cache',
      );
      assert.strictEqual(calls, 1);

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules WHERE url = $1`,
        { bind: [moduleURL] },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        0,
        'clearRealmDefinitions is honored — A did not re-insert the row',
      );
    });

    test('in-flight prerender result is dropped when clearAllDefinitions runs concurrently', async function (assert) {
      await dbAdapter.execute('DELETE FROM modules');

      // clearAllDefinitions drains state for every realm — including realms
      // that have never been individually invalidated. Use a fresh module
      // URL so the realm has no #generations entry going in; this guards
      // against the per-realm map missing the realm at clear time.
      let moduleURL = `${realmURL}stale-persist-clear-all.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          return buildModuleResponse(args.url, 'StalePersistClearAll', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'StalePersistClearAll',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      await lookup.clearAllDefinitions();

      releaseGate();
      let result = await Promise.allSettled([pA]);
      assert.strictEqual(
        result[0].status,
        'rejected',
        'A rejects after clearAllDefinitions leaves an empty cache',
      );
      assert.strictEqual(calls, 1);

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules WHERE url = $1`,
        { bind: [moduleURL] },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        0,
        'clearAllDefinitions is honored — A did not re-insert the row',
      );
    });

    test('invalidate of one module does not discard in-flight prerender for an unrelated module in the same realm', async function (assert) {
      // Per-module generation scoping regression guard: a realm-wide bump
      // would spuriously discard the unrelated in-flight's result.
      await dbAdapter.execute('DELETE FROM modules');

      let moduleInvalidated = `${realmURL}scoped-invalidate-target.gts`;
      let moduleUnaffected = `${realmURL}scoped-invalidate-bystander.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          let name =
            args.url === moduleUnaffected ? 'ScopedBystander' : 'ScopedTarget';
          return buildModuleResponse(args.url, name, []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // Bystander's prerender is in-flight.
      let pBystander = lookup.lookupDefinition({
        module: rri(moduleUnaffected),
        name: 'ScopedBystander',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      // Invalidate a DIFFERENT module in the same realm. With realm-wide
      // bumps this would trip the bystander's generation check; with
      // per-module bumps scoped to uniqueInvalidations, it shouldn't.
      await lookup.invalidate(moduleInvalidated);

      releaseGate();
      let definition = await pBystander;
      assert.strictEqual(
        definition?.displayName,
        'ScopedBystander',
        'bystander persisted normally — invalidate scope respected',
      );
      assert.strictEqual(calls, 1);

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules WHERE url = $1`,
        { bind: [moduleUnaffected] },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        1,
        'bystander row is persisted, not spuriously discarded',
      );
    });

    test('a settled in-flight promise does not delete a newer in-flight under the same key', async function (assert) {
      // Identity-check regression guard. Without the identity check in
      // loadDefinitionCacheEntry's .finally, A's settle would delete B's
      // freshly-installed entry and cause D to race a third prerender.
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}identity-check.gts`;
      let calls = 0;
      let gates: Array<{ release: () => void; promise: Promise<void> }> = [];

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          let release!: () => void;
          let promise = new Promise<void>((resolve) => {
            release = resolve;
          });
          gates.push({ release, promise });
          await promise;
          return buildModuleResponse(args.url, 'Identity', []);
        },
      };

      // setTimeout(0) is not reliable here: readFromDatabaseCache runs on
      // the I/O phase of the event loop, which fires after timers, so a
      // single macrotask yield can return before A has entered the
      // prerender mock. Poll until the expected number of prerenders have
      // started, with a generous bound for slow test environments.
      let waitForCalls = async (expected: number): Promise<void> => {
        let deadline = Date.now() + 5000;
        while (calls < expected) {
          if (Date.now() > deadline) {
            throw new Error(
              `waitForCalls timed out: expected ${expected}, saw ${calls}`,
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      // A enters #inFlight; parks at gates[0].
      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Identity',
      });
      // A is not awaited until the end of the test, and its rejection handler
      // would otherwise attach only then. A regression that makes A reject
      // would surface in that gap as an unhandled rejection, which
      // tests/index.ts rethrows — killing the process and taking the rest of
      // the shard with it. Attaching here keeps such a regression to a failed
      // assertion on the status asserted below.
      pA.catch(() => {});
      await waitForCalls(1);

      // invalidate drops A's #inFlight entry synchronously.
      await lookup.invalidate(moduleURL);

      // B re-enters #inFlight under the same key with a fresh pending.
      let pB = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Identity',
      });
      await waitForCalls(2);

      // C joins B's pending (same key, B is still in-flight).
      let pC = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Identity',
      });
      // Give C a chance to either coalesce or start its own prerender.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        calls,
        2,
        'C coalesced into B without adding a prerender',
      );

      // Release A's prerender. The invalidation discarded its result, so A
      // re-populates — and finds B already in-flight under the same key, so
      // it joins B rather than starting a third prerender. A therefore
      // settles with B, not before it.
      gates[0].release();

      // D should STILL coalesce into B. If A's finally deleted B's entry,
      // D would create a third prerender here.
      let pD = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'Identity',
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(
        calls,
        2,
        "D coalesced into B — A's settle did not delete B's #inFlight entry",
      );

      // Release B; everyone converges.
      gates[1].release();
      let [rA, rB, rC, rD] = await Promise.allSettled([pA, pB, pC, pD]);
      assert.strictEqual(rA.status, 'fulfilled');
      assert.strictEqual(rB.status, 'fulfilled');
      assert.strictEqual(rC.status, 'fulfilled');
      assert.strictEqual(rD.status, 'fulfilled');
      assert.strictEqual(
        calls,
        2,
        "A's retry joined B's in-flight populate instead of prerendering again",
      );
    });

    test('in-flight prerender persists normally when no invalidate runs', async function (assert) {
      // Regression guard against the generation check skipping persist
      // in the happy path (no concurrent invalidation).
      await dbAdapter.execute('DELETE FROM modules');

      let moduleURL = `${realmURL}stale-persist-happy-path.gts`;
      let calls = 0;
      let releaseGate!: () => void;
      let gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      let prerenderer: Prerenderer = {
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
        async prerenderModule(args: ModulePrerenderArgs) {
          calls++;
          await gate;
          return buildModuleResponse(args.url, 'StalePersistHappy', []);
        },
      };

      let lookup = new CachingDefinitionLookup(
        dbAdapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });

      let pA = lookup.lookupDefinition({
        module: rri(moduleURL),
        name: 'StalePersistHappy',
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      releaseGate();
      let definition = await pA;
      assert.strictEqual(definition?.displayName, 'StalePersistHappy');
      assert.strictEqual(calls, 1);

      let rows = (await dbAdapter.execute(
        `SELECT url FROM modules WHERE url = $1`,
        { bind: [moduleURL] },
      )) as { url: string }[];
      assert.strictEqual(
        rows.length,
        1,
        'persist proceeded normally when nothing invalidated mid-flight',
      );
    });
  });

  // Lightweight tests for the modules-table diagnostics persistence.
  // Uses createTestPgAdapter + an in-memory CachingDefinitionLookup directly
  // rather than the heavier setupPermissionedRealmsCached fixture, because
  // we only need a working pg adapter + a registered fake realm. Spinning
  // up the real realm-server / prerender-server / Chromium for a SQL-shape
  // assertion would dwarf the test's actual cost (and was timing out the
  // outer 60s qunit budget on cold runs).
  module('module-cache timing diagnostics', function (hooks) {
    let adapter: PgAdapter;
    let definitionLookup: CachingDefinitionLookup;
    let realmURL = 'http://127.0.0.1:4451/';
    let testUserId = '@user1:localhost';
    let nextPrerenderMeta:
      | import('@cardstack/runtime-common').PrerenderResponseMeta
      | undefined;
    // Override the field map/defs the mock returns for the Person definition,
    // so a test can drive a `searchable`-bearing FieldDefinition through the
    // persistence path and read it back out of `modules.definitions`.
    let nextPersonDefinitionParts:
      | { fields: Record<string, string>; fieldDefs: Record<string, any> }
      | undefined;
    // The lowered `@operation` declarations the mock hangs on the Person
    // definition, for driving them through the same persistence path. Left
    // undefined, the definition carries no `operations` key at all — which is
    // what every module that declares no operations produces.
    let nextPersonOperations: Record<string, any> | undefined;

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      let virtualNetwork = createVirtualNetwork();
      let mockPrerenderer: Prerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          let moduleURL = new URL(args.url);
          let modulePathWithoutExtension = moduleURL.href.replace(/\.gts$/, '');
          return Promise.resolve({
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: ['dep/a'],
            definitions: {
              [`${modulePathWithoutExtension}/Person`]: {
                type: 'definition',
                moduleURL: moduleURL.href,
                definition: {
                  type: 'card-def',
                  codeRef: { module: rri(moduleURL.href), name: 'Person' },
                  displayName: 'Person',
                  fields: nextPersonDefinitionParts?.fields ?? {},
                  fieldDefs: nextPersonDefinitionParts?.fieldDefs ?? {},
                  ...(nextPersonOperations
                    ? { operations: nextPersonOperations }
                    : {}),
                },
                types: [],
              },
            },
            ...(nextPrerenderMeta ? { meta: nextPrerenderMeta } : {}),
          });
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      definitionLookup = new CachingDefinitionLookup(
        adapter,
        mockPrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      definitionLookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });
      // Insert the user permission row required by the lookup's
      // permission probe — the row connects userId → realm so the lookup's
      // cache scope resolves cleanly.
      await adapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
         VALUES ($1, $2, true, true, true)`,
        { bind: [realmURL, testUserId] },
      );
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
      nextPrerenderMeta = undefined;
      nextPersonDefinitionParts = undefined;
      nextPersonOperations = undefined;
    });

    test('persists diagnostics from prerender meta on module rows', async function (assert) {
      nextPrerenderMeta = {
        requestId: 'req-test-123',
        diagnostics: {
          renderStage: 'waiting-stability',
          launchMs: 12,
          renderElapsedMs: 4321,
          totalElapsedMs: 4334,
        },
      };
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');

      let rows = (await adapter.execute(
        `SELECT diagnostics FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { diagnostics: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      let raw = rows[0].diagnostics;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      assert.strictEqual(persisted?.requestId, 'req-test-123');
      assert.strictEqual(persisted?.renderStage, 'waiting-stability');
      assert.strictEqual(persisted?.renderElapsedMs, 4321);
      assert.strictEqual(persisted?.launchMs, 12);
      assert.strictEqual(persisted?.totalElapsedMs, 4334);
    });

    test('persists null diagnostics when prerender returns no meta', async function (assert) {
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.strictEqual(definition?.displayName, 'Person');

      let rows = (await adapter.execute(
        `SELECT diagnostics FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { diagnostics: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      assert.strictEqual(
        rows[0].diagnostics,
        null,
        'diagnostics is null when meta is absent',
      );
    });

    test('persists searchablePathIssues from prerender meta on module rows', async function (assert) {
      // The module-prerender route's definition-build validation records
      // unresolvable `searchable` paths on meta.diagnostics; this is the
      // channel that lands them in `modules.diagnostics` for authors to see.
      let searchablePathIssues = [
        {
          codeRef: `${realmURL}person/Person`,
          fieldName: 'reviewer',
          path: 'addresss',
        },
      ];
      nextPrerenderMeta = { diagnostics: { searchablePathIssues } };
      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      let rows = (await adapter.execute(
        `SELECT diagnostics FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { diagnostics: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      let raw = rows[0].diagnostics;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      assert.deepEqual(
        persisted?.searchablePathIssues,
        searchablePathIssues,
        'searchablePathIssues persisted to modules.diagnostics',
      );
    });

    test("persists a field's searchable annotation into modules.definitions", async function (assert) {
      // getFieldDefinitions mirrors `searchable` onto the cached
      // FieldDefinition; confirm the raw value survives the persistence path
      // into the `modules.definitions` JSON the loaderless query compiler reads.
      nextPersonDefinitionParts = {
        fields: { reviewer: 'f0' },
        fieldDefs: {
          f0: {
            type: 'linksTo',
            isPrimitive: false,
            isComputed: false,
            fieldOrCard: {
              module: rri(`${realmURL}author.gts`),
              name: 'Author',
            },
            searchable: 'address',
          },
        },
      };
      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      let rows = (await adapter.execute(
        `SELECT definitions FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { definitions: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      let raw = rows[0].definitions;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      let personEntry = persisted[Object.keys(persisted)[0]];
      let definition = personEntry.definition;
      let reviewerDefId = definition.fields.reviewer;
      assert.strictEqual(
        definition.fieldDefs[reviewerDefId].searchable,
        'address',
        'searchable survives into the persisted modules.definitions JSON',
      );
    });

    test("round-trips a type's lowered operations through modules.definitions", async function (assert) {
      // The definition-cache entry is the whole channel an operation reaches
      // the realm through — a card's JSON names its type, and the type's
      // entry carries the operation — so what matters is that the lowered
      // JSON survives the persistence path byte for byte, program text
      // included.
      nextPersonOperations = {
        addComment: {
          base: 'transform',
          params: {
            body: {
              kind: 'field',
              codeRef: { module: `${realmURL}string`, name: 'default' },
            },
          },
          program: {
            source: 'append(.comments;{body:params("body"),postedBy:actor()});',
            syntax: 'solidified',
          },
          deterministic: true,
        },
        // The source-level writes carry no program at all: what reaches the
        // realm for one is the item template it substitutes into the stored
        // file, markers and all.
        logEvent: {
          base: 'appendContainsMany',
          params: {
            body: {
              kind: 'field',
              codeRef: { module: `${realmURL}string`, name: 'default' },
            },
          },
          items: {
            events: {
              body: { $ref: 'params', key: 'body' },
              at: { $ref: 'realmConfig', key: 'clock' },
            },
          },
          deterministic: true,
        },
        record: {
          base: 'appendLine',
          params: {
            line: {
              kind: 'field',
              codeRef: { module: `${realmURL}string`, name: 'default' },
            },
          },
          deterministic: true,
        },
      };
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.deepEqual(
        definition?.operations,
        nextPersonOperations,
        'the lookup answers with the operations the entry carries',
      );

      let rows = (await adapter.execute(
        `SELECT definitions FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { definitions: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      let raw = rows[0].definitions;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      let personEntry = persisted[Object.keys(persisted)[0]];
      assert.deepEqual(
        personEntry.definition.operations,
        nextPersonOperations,
        'operations survive into the persisted modules.definitions JSON',
      );
    });

    test('a type that declares no operations has no operations key at all', async function (assert) {
      let definition = await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });
      assert.ok(definition, 'the lookup answered');
      assert.notOk(
        definition ? 'operations' in definition : undefined,
        'the entry for every existing card is unchanged',
      );

      let rows = (await adapter.execute(
        `SELECT definitions FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { definitions: unknown }[];
      let raw = rows[0].definitions;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      let personEntry = persisted[Object.keys(persisted)[0]];
      assert.notOk(
        'operations' in personEntry.definition,
        'and nothing is persisted for it either',
      );
    });

    test('persists operationIssues from prerender meta on module rows', async function (assert) {
      // Lowering records a bad declaration rather than throwing, and this is
      // the channel that puts the finding where an author sees it — the same
      // one `searchablePathIssues` travels.
      let operationIssues: OperationLoweringDiagnostic[] = [
        {
          codeRef: `${realmURL}person/Person`,
          code: 'unknown-field',
          operation: 'addComment',
          path: 'append.to',
          message: '"commnets" is not a field of this type',
        },
      ];
      nextPrerenderMeta = { diagnostics: { operationIssues } };
      await definitionLookup.lookupDefinition({
        module: rri(`${realmURL}person.gts`),
        name: 'Person',
      });

      let rows = (await adapter.execute(
        `SELECT diagnostics FROM modules WHERE url = $1`,
        { bind: [`${realmURL}person.gts`] },
      )) as { diagnostics: unknown }[];
      assert.strictEqual(rows.length, 1, 'one modules row was written');
      let raw = rows[0].diagnostics;
      let persisted =
        typeof raw === 'string'
          ? (JSON.parse(raw) as Record<string, any>)
          : (raw as Record<string, any>);
      assert.deepEqual(
        persisted?.operationIssues,
        operationIssues,
        'operationIssues persisted to modules.diagnostics',
      );
    });
  });

  // Lightweight tests for the worker pre-warm path. Like the timing
  // diagnostics module above, these use createTestPgAdapter + an in-memory
  // CachingDefinitionLookup rather than the heavier
  // setupPermissionedRealmsCached fixture — pre-warm runs in the worker,
  // which has no realm-server / prerender / Chromium, so we only need a pg
  // adapter, a fake registered realm for the reader, and a mock prerenderer.

  // A search over a type whose definition could not be read: an engine whose
  // lookup fails first and then works, the way a cold start's prerenders do.
  // Lightweight like the module above — a pg adapter and a registered fake
  // realm, no indexing — so a recovered search answers an empty page; what
  // these assert is that a failed lookup is never that answer.
  module('search over a failing definition lookup', function (hooks) {
    let adapter: PgAdapter;
    let definitionLookup: CachingDefinitionLookup;
    let virtualNetwork: VirtualNetwork;
    let realmURL = 'http://127.0.0.1:4452/';
    let testUserId = '@user1:localhost';
    let timedOut = false;
    let prerenderCalls = 0;

    let personRef = () => ({
      module: rri(`${realmURL}person`),
      name: 'Person',
    });
    let search = (
      lookup: DefinitionLookup,
      opts: Record<string, unknown> = {},
    ) =>
      new IndexQueryEngine(adapter, lookup, virtualNetwork).search(
        new URL(realmURL),
        { filter: { on: personRef(), eq: { name: 'Maple' } } } as any,
        opts as any,
        { kind: 'dataOnly' } as any,
      );

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      virtualNetwork = createVirtualNetwork();
      timedOut = false;
      prerenderCalls = 0;
      let prerenderer: Prerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderCalls++;
          if (timedOut) {
            return buildModuleResponse(args.url, 'Person', [], {
              type: 'module-error',
              error: {
                id: args.url,
                message: 'Render timeout after 30000ms',
                status: 504,
                title: 'Render timeout',
                deps: [],
                additionalErrors: null,
              },
            });
          }
          let moduleURL = new URL(args.url);
          let base = moduleURL.href.replace(/\.gts$/, '');
          return {
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: [],
            definitions: {
              [`${base}/Person`]: {
                type: 'definition',
                moduleURL: moduleURL.href,
                definition: {
                  type: 'card-def',
                  codeRef: { module: rri(moduleURL.href), name: 'Person' },
                  displayName: 'Person',
                  fields: { name: 'f0' },
                  fieldDefs: {
                    f0: {
                      type: 'contains',
                      isPrimitive: true,
                      isComputed: false,
                      fieldOrCard: {
                        module: rri('@cardstack/base/string'),
                        name: 'default',
                      },
                      serializerName: undefined,
                    },
                  },
                },
                types: [],
              },
            },
          } as ModuleRenderResponse;
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      definitionLookup = new CachingDefinitionLookup(
        adapter,
        prerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      definitionLookup.registerRealm({
        url: realmURL,
        async getRealmOwnerUserId() {
          return testUserId;
        },
        async visibility() {
          return 'private';
        },
      });
      await adapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
         VALUES ($1, $2, true, true, true)`,
        { bind: [realmURL, testUserId] },
      );
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
    });

    test('a module whose prerender timed out is never answered as ok, 0 rows', async function (assert) {
      timedOut = true;
      await assert.rejects(
        definitionLookup.lookupDefinition(personRef()),
        (e: any) => isTransientDefinitionLookupError(e),
        'the cached timeout row is a transient failure, not a missing type',
      );
      // While the timeout row stands (ERROR_CACHE_TTL_MS), every search on the
      // type is refused rather than answered empty.
      for (let attempt of [1, 2]) {
        await assert.rejects(
          search(definitionLookup),
          (e: any) => e?.status === 503,
          `search ${attempt} over the timed-out type is refused, not ok 0`,
        );
      }
      timedOut = false;
      await adapter.execute(`UPDATE modules SET created_at = $1`, {
        bind: [Date.now() - 60_000],
      });
      let result = await search(definitionLookup);
      assert.deepEqual(result.results, [], 'answers once the row ages out');
      assert.ok(prerenderCalls >= 2, 'the module was prerendered again');
    });
  });

  module('remote realm visibility probe', function (hooks) {
    let adapter: PgAdapter;
    let localRealmURL = 'http://127.0.0.1:4453/';
    let testUserId = '@user1:localhost';

    // A module in a realm this lookup does not host is placed by probing the
    // realm that holds it, and every case below is one the probe cannot place:
    // buildLookupContext returns null and the lookup throws before it reads or
    // writes the definition cache. What is under test is therefore what the
    // probe costs, not what gets cached.
    let localRealm = {
      url: localRealmURL,
      async getRealmOwnerUserId() {
        return testUserId;
      },
      async visibility(): Promise<'private'> {
        return 'private';
      },
    };

    let unusedPrerenderer: Prerenderer = {
      async prerenderModule(): Promise<ModuleRenderResponse> {
        throw new Error(
          'a probe that cannot place its module must never reach the prerenderer',
        );
      },
      async prerenderVisit() {
        throw new Error('Not implemented in mock');
      },
      async runCommand() {
        throw new Error('Not implemented in mock');
      },
    };

    let virtualNetwork: VirtualNetwork;
    let sharedLookup: CachingDefinitionLookup;
    let lookup: DefinitionLookup;

    // A realm like the one above but owned by someone else, so a lookup
    // scoped to it probes as a different user.
    function realmOwnedBy(url: string, userId: string) {
      return {
        url,
        async getRealmOwnerUserId() {
          return userId;
        },
        async visibility(): Promise<'private'> {
          return 'private';
        },
      };
    }

    hooks.before(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
    });

    hooks.after(async function () {
      await closeTestPgAdapter(adapter);
    });

    hooks.beforeEach(function () {
      virtualNetwork = createVirtualNetwork();
      // One instance per test, so the probe maps a test observes are its own.
      sharedLookup = new CachingDefinitionLookup(
        adapter,
        unusedPrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );
      lookup = sharedLookup.forRealm(localRealm);
    });

    test('a probe whose remote never answers is abandoned at its own deadline', async function (assert) {
      let remoteModuleURL = 'http://silent-remote-realm/person.gts';
      let probed = false;

      // A remote that accepts the request and then goes quiet, and that
      // ignores the abort signal entirely — which is the shape that matters,
      // because the signal is rebuilt by every layer between here and the
      // socket (URL remapping, the retry wrapper, the undici dispatcher) and
      // a probe must be bounded even where none of them honors it. A handler
      // that resolved on abort instead would pass on the strength of the
      // signal alone and say nothing about the caller's own bound.
      let handler = async (request: Request) => {
        if (request.method !== 'HEAD' || request.url !== remoteModuleURL) {
          return null;
        }
        probed = true;
        return await new Promise<Response>(() => {});
      };
      virtualNetwork.mount(handler);

      try {
        let startedAt = Date.now();
        await assert.rejects(
          lookup.lookupDefinition({
            module: rri(remoteModuleURL),
            name: 'Person',
          }),
          'a realm that never answers the probe reads as one that cannot place the module',
        );
        let elapsed = Date.now() - startedAt;

        assert.true(probed, 'the remote was probed');
        assert.ok(
          elapsed < 9_000,
          `the probe is abandoned on the caller's own deadline rather than on the network's (took ${elapsed}ms)`,
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('concurrent probes of one module by one caller share a single request', async function (assert) {
      let remoteModuleURL = 'http://slow-remote-realm/person.gts';
      let probes = 0;
      let releaseProbe: (() => void) | undefined;
      let probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });

      // A 404 answer: enough to establish that the probe was made, while
      // leaving no unreachable-origin record behind — so the count below
      // measures concurrent probes sharing one request and nothing else.
      let handler = async (request: Request) => {
        if (request.method !== 'HEAD' || request.url !== remoteModuleURL) {
          return null;
        }
        probes++;
        await probeGate;
        return new Response(null, { status: 404 });
      };
      virtualNetwork.mount(handler);

      try {
        let lookups = [1, 2, 3].map(() =>
          assert.rejects(
            lookup.lookupDefinition({
              module: rri(remoteModuleURL),
              name: 'Person',
            }),
            'no module to place under a path the realm does not serve',
          ),
        );
        // Let all three lookups reach the probe before any probe answers, so
        // a first probe that happened to settle early cannot be mistaken for
        // three probes having been shared.
        await new Promise((resolve) => setTimeout(resolve, 50));
        releaseProbe!();
        await Promise.all(lookups);

        assert.strictEqual(
          probes,
          1,
          'three concurrent lookups of one module probe the remote realm once',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('an origin whose probe failed at the transport is not probed again while the record stands', async function (assert) {
      let remoteRealmURL = 'http://unreachable-remote-realm/';
      let probes = 0;

      // A transport failure — the connection never opens — as opposed to a
      // server that answers with a status. It is a property of the origin, so
      // the one record covers every module under it.
      let handler = async (request: Request) => {
        if (
          request.method !== 'HEAD' ||
          !request.url.startsWith(remoteRealmURL)
        ) {
          return null;
        }
        probes++;
        throw new TypeError('fetch failed');
      };
      virtualNetwork.mount(handler);

      try {
        for (let moduleName of ['person.gts', 'pet.gts', 'person.gts']) {
          await assert.rejects(
            lookup.lookupDefinition({
              module: rri(`${remoteRealmURL}${moduleName}`),
              name: 'Person',
            }),
            `${moduleName} cannot be placed while the realm holding it is unreachable`,
          );
        }

        assert.strictEqual(
          probes,
          2,
          'the first lookup makes one request and one retry; later lookups under the origin read the record instead of the network',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('a probe whose request fails once at the transport is made again, and the answer leaves no record', async function (assert) {
      // A connection that drops once — reset, refused or vanished — and then
      // answers. Recording the origin on the first failure would read every
      // type under it as nonexistent for the whole window.
      let remoteRealmURL = 'http://flaky-remote-realm/';
      let attempted: string[] = [];
      let failuresLeft = 1;

      let handler = async (request: Request) => {
        if (
          request.method !== 'HEAD' ||
          !request.url.startsWith(remoteRealmURL)
        ) {
          return null;
        }
        attempted.push(request.url);
        if (failuresLeft > 0) {
          failuresLeft--;
          throw new TypeError('fetch failed');
        }
        // A 404: an answer, which proves the origin reachable, while leaving
        // nothing to place, so the lookup rejects before it reaches the
        // prerenderer.
        return new Response(null, { status: 404 });
      };
      virtualNetwork.mount(handler);

      try {
        await assert.rejects(
          lookup.lookupDefinition({
            module: rri(`${remoteRealmURL}person.gts`),
            name: 'Person',
          }),
          'the module is not placed: the retried probe was answered 404',
        );
        assert.deepEqual(
          attempted,
          [`${remoteRealmURL}person.gts`, `${remoteRealmURL}person.gts`],
          'the probe that failed at the transport is made once more',
        );

        attempted.length = 0;
        await assert.rejects(
          lookup.lookupDefinition({
            module: rri(`${remoteRealmURL}pet.gts`),
            name: 'Person',
          }),
          'a later entry under the same origin still cannot be placed',
        );
        assert.deepEqual(
          attempted,
          [`${remoteRealmURL}pet.gts`],
          'the origin is probed again rather than read as unreachable',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('a deadline is not mistaken for a retryable failure on a retryable origin', async function (assert) {
      // `localhost` is a retryable host in the test suite, so this probe goes
      // through the retry loop rather than past it. The retry layer classifies
      // by error name and treats only a caller's abort as final; a deadline
      // that raised anything else would be retried, leaving attempts running
      // in the background after the deadline had been reported. The probe's
      // own retry of a transport failure must not take the deadline for one
      // either, so this also pins that a deadline ends the probe after its
      // first request.
      let remoteModuleURL = 'http://localhost:9/person.gts';
      let attempts = 0;

      // Rejects with the abort reason the way a real fetch does, which is what
      // puts the reason's name in front of the retry layer's classifier. A
      // handler that ignored the signal would leave the request pending
      // instead, and the retry loop — which only ever sees rejections — would
      // never be reached at all, so the test would pass whatever the name.
      let handler = async (request: Request) => {
        if (request.method !== 'HEAD' || request.url !== remoteModuleURL) {
          return null;
        }
        attempts++;
        return await new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          );
        });
      };
      virtualNetwork.mount(handler);

      try {
        let startedAt = Date.now();
        await assert.rejects(
          lookup.lookupDefinition({
            module: rri(remoteModuleURL),
            name: 'Person',
          }),
          'a retryable origin that never answers still cannot place the module',
        );
        let elapsed = Date.now() - startedAt;

        assert.strictEqual(attempts, 1, 'the probe was attempted once');
        assert.ok(
          elapsed < 9_000,
          `the deadline ended the probe rather than the retry ladder (took ${elapsed}ms)`,
        );

        // Longer than the first retry's backoff, so a retried attempt would
        // have landed by now.
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.strictEqual(
          attempts,
          1,
          'no further attempt is issued after the deadline is reported',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('an origin answering one probe clears a record another probe left', async function (assert) {
      // The record is written by a probe that fails at the transport, and read
      // before any probe is made — so the only way a probe reaches an origin
      // that is already recorded is by having been in flight when the record
      // was written. That overlap is what this covers: leaving the record
      // standing would hide a realm that is demonstrably answering.
      let remoteRealmURL = 'http://recovering-remote-realm/';
      let attempted: string[] = [];
      let releaseFailing: (() => void) | undefined;
      let releaseAnswering: (() => void) | undefined;
      let failingGate = new Promise<void>((resolve) => {
        releaseFailing = resolve;
      });
      let answeringGate = new Promise<void>((resolve) => {
        releaseAnswering = resolve;
      });

      let handler = async (request: Request) => {
        if (
          request.method !== 'HEAD' ||
          !request.url.startsWith(remoteRealmURL)
        ) {
          return null;
        }
        attempted.push(request.url);
        if (request.url.endsWith('/fails.gts')) {
          await failingGate;
          throw new TypeError('fetch failed');
        }
        await answeringGate;
        return new Response(null, { status: 404 });
      };
      virtualNetwork.mount(handler);

      try {
        let failing = assert.rejects(
          lookup.lookupDefinition({
            module: rri(`${remoteRealmURL}fails.gts`),
            name: 'Person',
          }),
          'the entry whose probe fails at the transport cannot be placed',
        );
        let answering = assert.rejects(
          lookup.lookupDefinition({
            module: rri(`${remoteRealmURL}answers.gts`),
            name: 'Person',
          }),
          'the entry whose probe is answered 404 has no module to place',
        );

        // Both probes are past the record check before either settles; the
        // failing one then records the origin, and the answered one has to
        // clear it.
        await new Promise((resolve) => setTimeout(resolve, 50));
        releaseFailing!();
        await failing;
        releaseAnswering!();
        await answering;

        attempted.length = 0;
        await assert.rejects(
          lookup.lookupDefinition({
            module: rri(`${remoteRealmURL}later.gts`),
            name: 'Person',
          }),
          'a later entry under the same origin still cannot be placed',
        );
        assert.deepEqual(
          attempted,
          [`${remoteRealmURL}later.gts`],
          'the origin is probed again rather than read as unreachable',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('two owners probing one module do not share a visibility result', async function (assert) {
      // The probe's answer decides `cacheScope` and `cacheUserId`, so sharing
      // one across callers would hand one user's view of a private realm to
      // another. Each caller must get its own request, carrying its own
      // assumed user.
      let remoteRealmURL = 'http://per-user-remote-realm/';
      let remoteModuleURL = `${remoteRealmURL}person.gts`;
      let firstOwner = '@owner-one:localhost';
      let secondOwner = '@owner-two:localhost';
      let assumedUsers: string[] = [];
      let release: (() => void) | undefined;
      let gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      let handler = async (request: Request) => {
        if (request.method !== 'HEAD' || request.url !== remoteModuleURL) {
          return null;
        }
        assumedUsers.push(request.headers.get('X-Boxel-Assume-User') ?? '');
        await gate;
        return new Response(null, { status: 404 });
      };
      virtualNetwork.mount(handler);

      try {
        let asFirst = sharedLookup.forRealm(
          realmOwnedBy('http://127.0.0.1:4454/', firstOwner),
        );
        let asSecond = sharedLookup.forRealm(
          realmOwnedBy('http://127.0.0.1:4455/', secondOwner),
        );

        let lookups = [asFirst, asSecond].map((scoped) =>
          assert.rejects(
            scoped.lookupDefinition({
              module: rri(remoteModuleURL),
              name: 'Person',
            }),
            'neither caller finds a module to place',
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
        release!();
        await Promise.all(lookups);

        assert.deepEqual(
          assumedUsers.slice().sort(),
          [firstOwner, secondOwner].slice().sort(),
          'each owner gets its own probe, carrying its own assumed user',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });

    test('a probe answered with a status is repeated rather than recorded', async function (assert) {
      let remoteModuleURL = 'http://answering-remote-realm/person.gts';
      let probes = 0;

      // A 404 says the path is absent, not that the origin is unreachable, so
      // it must not suppress the next probe: the module may appear a moment
      // later, and a realm that answers is already cheap to ask.
      let handler = async (request: Request) => {
        if (request.method !== 'HEAD' || request.url !== remoteModuleURL) {
          return null;
        }
        probes++;
        return new Response(null, { status: 404 });
      };
      virtualNetwork.mount(handler);

      try {
        for (let attempt of [1, 2]) {
          await assert.rejects(
            lookup.lookupDefinition({
              module: rri(remoteModuleURL),
              name: 'Person',
            }),
            `attempt ${attempt} finds no module to place`,
          );
        }

        assert.strictEqual(
          probes,
          2,
          'an origin that answers is probed again on the next lookup',
        );
      } finally {
        virtualNetwork.unmount(handler);
      }
    });
  });

  module('module pre-warm (worker bare lookup)', function (hooks) {
    let adapter: PgAdapter;
    let realmURL = 'http://127.0.0.1:4452/';
    let testUserId = '@user1:localhost';
    let prerenderModuleCalls = 0;
    let prerenderModulePriorities: (number | undefined)[] = [];

    function buildMockPrerenderer(): Prerenderer {
      return {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderModuleCalls++;
          prerenderModulePriorities.push(args.priority);
          let moduleURL = new URL(args.url);
          let modulePathWithoutExtension = moduleURL.href.replace(/\.gts$/, '');
          return Promise.resolve({
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: [],
            definitions: {
              [`${modulePathWithoutExtension}/Person`]: {
                type: 'definition',
                moduleURL: moduleURL.href,
                definition: {
                  type: 'card-def',
                  codeRef: { module: rri(moduleURL.href), name: 'Person' },
                  displayName: 'Person',
                  fields: {},
                  fieldDefs: {},
                },
                types: [],
              },
            },
          }) as Promise<ModuleRenderResponse>;
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
    }

    let fakeRealm = {
      url: realmURL,
      async getRealmOwnerUserId() {
        return testUserId;
      },
      async visibility(): Promise<'private'> {
        return 'private';
      },
    };

    hooks.beforeEach(async function () {
      prepareTestDB();
      adapter = await createTestPgAdapter();
      prerenderModuleCalls = 0;
      prerenderModulePriorities = [];
      // The reader's prerender (on a cache miss) resolves permissions for
      // the realm owner; the populate path likewise prerenders as the owner.
      await adapter.execute(
        `INSERT INTO realm_user_permissions (realm_url, username, read, write, realm_owner)
         VALUES ($1, $2, true, true, true)`,
        { bind: [realmURL, testUserId] },
      );
    });

    hooks.afterEach(async function () {
      await closeTestPgAdapter(adapter);
    });

    test('explicit-context populate persists where the self-resolving lookup no-ops', async function (assert) {
      let virtualNetwork = createVirtualNetwork();

      // The indexer worker constructs a bare CachingDefinitionLookup and
      // never registers the realm — registerRealm is only reached via
      // forRealm, which the realm-server alone calls. Reproduce that.
      let workerLookup = new CachingDefinitionLookup(
        adapter,
        buildMockPrerenderer(),
        virtualNetwork,
        testCreatePrerenderAuth,
      );

      // Self-resolving path: with no registered realm and no requesting
      // realm, buildLookupContext returns null, so getCachedDefinitions is a
      // silent no-op — it never reaches the prerenderer and persists
      // nothing. This is the bug pre-warm was silently hitting.
      let noOp = await workerLookup.getCachedDefinitions(
        `${realmURL}person.gts`,
      );
      assert.strictEqual(
        noOp,
        undefined,
        'self-resolving lookup on a bare worker lookup returns undefined',
      );
      assert.strictEqual(
        prerenderModuleCalls,
        0,
        'no-op path never reached the prerenderer',
      );
      let afterNoOp = await adapter.execute('SELECT url FROM modules');
      assert.strictEqual(
        afterNoOp.length,
        0,
        'no-op path persisted zero module rows',
      );

      // Explicit-context path: pre-warm supplies the same context the
      // visit-phase reader produces (realm-auth / realm-owner user id), so
      // the read-through populate persists a row.
      let entry = await workerLookup.populateDefinitionCacheEntry({
        moduleURL: `${realmURL}person.gts`,
        realmURL,
        resolvedRealmURL: realmURL,
        cacheScope: 'realm-auth',
        cacheUserId: testUserId,
        prerenderUserId: testUserId,
        priority: 10,
      });
      assert.ok(entry, 'explicit-context populate returned an entry');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'explicit-context populate fired the prerenderer once',
      );
      assert.deepEqual(
        prerenderModulePriorities,
        [10],
        'job priority forwarded to the prerenderer',
      );
      let afterPopulate = await adapter.execute(
        `SELECT url FROM modules WHERE resolved_realm_url = $1`,
        { bind: [realmURL] },
      );
      assert.ok(
        afterPopulate.length > 0,
        'explicit-context populate persisted module rows',
      );

      // The key it wrote must be the one the visit-phase reader reads. A
      // realm-scoped reader (registered realm, same realm-auth/owner key)
      // reads the pre-warmed row without re-firing the prerenderer —
      // proving the warm key matches the read key (no silent mismatch).
      let readerLookup = new CachingDefinitionLookup(
        adapter,
        buildMockPrerenderer(),
        createVirtualNetwork(),
        testCreatePrerenderAuth,
      );
      readerLookup.registerRealm(fakeRealm);
      let cached = await readerLookup.getCachedDefinitions(
        `${realmURL}person.gts`,
      );
      assert.ok(cached, 'realm-scoped reader read the pre-warmed row');
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'reader hit the cache the pre-warm wrote — no second prerender',
      );
    });

    test('pre-warm does not persist error entries for modules that fail to prerender', async function (assert) {
      // The realm-wide `.gts`/`.gjs` sweep speculatively warms every card
      // module, so it also touches `.gts` files that aren't cards and fail
      // to prerender (a non-card `realm.gts`). A non-missing prerender
      // error must NOT be persisted — that would pollute the modules cache
      // with error rows no reader asked for.
      let erroringModule = `${realmURL}realm.gts`;
      let errorPrerenderer: Prerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderModuleCalls++;
          return Promise.resolve({
            id: args.url,
            status: 'error',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: [],
            definitions: {},
            error: {
              type: 'module-error',
              error: {
                id: args.url,
                message: 'simulated non-card module render failure',
                status: 500,
                title: 'Module error',
                deps: [],
                additionalErrors: null,
              },
            },
          }) as Promise<ModuleRenderResponse>;
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      let workerLookup = new CachingDefinitionLookup(
        adapter,
        errorPrerenderer,
        createVirtualNetwork(),
        testCreatePrerenderAuth,
      );

      let entry = await workerLookup.populateDefinitionCacheEntry({
        moduleURL: erroringModule,
        realmURL,
        resolvedRealmURL: realmURL,
        cacheScope: 'realm-auth',
        cacheUserId: testUserId,
        prerenderUserId: testUserId,
        priority: 0,
      });
      assert.strictEqual(
        prerenderModuleCalls,
        1,
        'pre-warm did attempt the prerender',
      );
      assert.strictEqual(
        entry,
        undefined,
        'pre-warm returns undefined for a module that failed to prerender',
      );
      let rows = await adapter.execute(
        `SELECT url, error_doc FROM modules WHERE url = $1`,
        { bind: [erroringModule] },
      );
      assert.strictEqual(
        rows.length,
        0,
        'pre-warm persisted no row (no error_doc) for the failed module',
      );
    });

    test("pre-warm sweep leaves out the modules the realm's ignore rules exclude", async function (assert) {
      let files: Record<string, string> = {
        'card.gts': '',
        'card.test.gts': '',
        'scripts/build.gts': '',
        'notes.md': '',
        '.boxelignore': '.boxelignore\n*.test.gts\nscripts/\n',
      };
      let reader: Reader = {
        readFile: async (url: URL) => {
          let path = url.href.slice(realmURL.length);
          return path in files
            ? { content: files[path], lastModified: 0, path }
            : undefined;
        },
        readStream: () => {
          throw new Error('reader should not stream in this test');
        },
        mtimes: async () =>
          Object.fromEntries(
            Object.keys(files).map((path) => [`${realmURL}${path}`, 1]),
          ),
      };

      assert.deepEqual(
        await realmCardModulesToWarm(new URL(realmURL), reader),
        [`${realmURL}card.gts`],
        'test files and scripts are not swept',
      );
    });

    test('pre-warm sweep warms only realm-own modules, skipping cross-realm deps', async function (assert) {
      // The populate keys every row on the job realm's cache context, while
      // the render-phase reader keys a module's row on the realm the module
      // lives in. A cross-realm dep (a base module, an icon module) pulled in
      // through the deps layer must therefore be skipped: warming it would
      // fire a real prerender and persist a row under a key no reader ever
      // consults — for a realm whose instances depend on the shared base
      // modules, that is ~a hundred wasted serial prerenders on the critical
      // path of every fresh publish.
      let virtualNetwork = createVirtualNetwork();
      let prerenderedModuleUrls: string[] = [];
      let capturingPrerenderer: Prerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderedModuleUrls.push(args.url);
          let moduleURL = new URL(args.url);
          let modulePathWithoutExtension = moduleURL.href.replace(
            /\.(gts|ts)$/,
            '',
          );
          return Promise.resolve({
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: [],
            definitions: {
              [`${modulePathWithoutExtension}/Example`]: {
                type: 'definition',
                moduleURL: moduleURL.href,
                definition: {
                  type: 'card-def',
                  codeRef: { module: rri(moduleURL.href), name: 'Example' },
                  displayName: 'Example',
                  fields: {},
                  fieldDefs: {},
                },
                types: [],
              },
            },
          }) as Promise<ModuleRenderResponse>;
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      let workerLookup = new CachingDefinitionLookup(
        adapter,
        capturingPrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );

      let sweepModule = `${realmURL}pet.gts`;
      let realmOwnHelper = `${realmURL}lib/helpers.ts`;
      let baseDep = 'https://cardstack.com/base/card-api';
      let iconDep =
        'http://localhost:4206/@cardstack/boxel-icons/v1/icons/rocket';
      let instanceUrl = `${realmURL}Pet/1.json`;
      // Never consulted: the instance's deps row below supplies the dep
      // signal, so the novel-`.json` disk fallback stays untaken.
      let unusedReader: Reader = {
        readFile: () => {
          throw new Error('reader should not be consulted in this test');
        },
        readStream: () => {
          throw new Error('reader should not be consulted in this test');
        },
        mtimes: () => {
          throw new Error('reader should not be consulted in this test');
        },
      };
      let jobInfo: JobInfo = {
        jobId: 1,
        reservationId: 1,
        priority: 10,
        queueWaitMs: null,
        concurrencyGroup: null,
        laneFamily: null,
      };

      let warmed = await preWarmModulesTable({
        realmURL: new URL(realmURL),
        invalidations: [new URL(instanceUrl)],
        allRealmCardModules: [sweepModule],
        definitionLookup: workerLookup,
        virtualNetwork,
        reader: unusedReader,
        getDependencyRows: async () =>
          [
            {
              url: instanceUrl,
              type: 'instance',
              deps: [realmOwnHelper, baseDep, iconDep],
              hasError: false,
              isDeleted: false,
              errorDoc: null,
            },
          ] as DependencyIndexRow[],
        getModuleCacheContext: async () => ({
          resolvedRealmURL: realmURL,
          cacheScope: 'realm-auth' as const,
          authUserId: testUserId,
        }),
        prerenderUserId: testUserId,
        jobPriority: 10,
        jobInfo,
        log: logger('test-prewarm'),
        perfLog: logger('test-prewarm-perf'),
      });

      assert.strictEqual(
        warmed,
        2,
        'only the realm-own modules were warmed (sweep module + deps-layer helper)',
      );
      assert.deepEqual(
        prerenderedModuleUrls.sort(),
        [sweepModule, realmOwnHelper].sort(),
        'the prerenderer fired only for realm-own modules',
      );
      let rows = (await adapter.execute(`SELECT url FROM modules`)) as {
        url: string;
      }[];
      assert.strictEqual(
        rows.length,
        2,
        'exactly the two realm-own modules were persisted',
      );
      assert.ok(
        rows.every((row) => row.url.startsWith(realmURL)),
        `every persisted module row is realm-own (got: ${rows
          .map((row) => row.url)
          .join(', ')})`,
      );
    });

    test('pre-warm sweep skips file deps that are not modules', async function (assert) {
      let virtualNetwork = createVirtualNetwork();
      let prerenderedModuleUrls: string[] = [];
      let capturingPrerenderer: Prerenderer = {
        async prerenderModule(args: ModulePrerenderArgs) {
          prerenderedModuleUrls.push(args.url);
          return Promise.resolve({
            id: 'example-id',
            status: 'ready',
            nonce: '12345',
            isShimmed: false,
            lastModified: +new Date(),
            createdAt: +new Date(),
            deps: [],
            definitions: {},
          }) as Promise<ModuleRenderResponse>;
        },
        async prerenderVisit() {
          throw new Error('Not implemented in mock');
        },
        async runCommand() {
          throw new Error('Not implemented in mock');
        },
      };
      let workerLookup = new CachingDefinitionLookup(
        adapter,
        capturingPrerenderer,
        virtualNetwork,
        testCreatePrerenderAuth,
      );

      let markdownFile = `${realmURL}docs/accordion.md`;
      let imageFile = `${realmURL}images/hero.png`;
      let helperModule = `${realmURL}lib/helpers.ts`;
      let dottedModule = `${realmURL}components/accordion.usage`;
      let unusedReader: Reader = {
        readFile: () => {
          throw new Error('reader should not be consulted in this test');
        },
        readStream: () => {
          throw new Error('reader should not be consulted in this test');
        },
        mtimes: () => {
          throw new Error('reader should not be consulted in this test');
        },
      };

      await preWarmModulesTable({
        realmURL: new URL(realmURL),
        invalidations: [new URL(markdownFile)],
        allRealmCardModules: [],
        definitionLookup: workerLookup,
        virtualNetwork,
        reader: unusedReader,
        getDependencyRows: async () =>
          [
            {
              url: markdownFile,
              type: 'file',
              deps: [markdownFile, imageFile, helperModule, dottedModule],
              hasError: false,
              isDeleted: false,
              errorDoc: null,
            },
          ] as DependencyIndexRow[],
        getModuleCacheContext: async () => ({
          resolvedRealmURL: realmURL,
          cacheScope: 'realm-auth' as const,
          authUserId: testUserId,
        }),
        prerenderUserId: testUserId,
        jobPriority: 10,
        jobInfo: {
          jobId: 1,
          reservationId: 1,
          priority: 10,
          queueWaitMs: null,
          concurrencyGroup: null,
          laneFamily: null,
        },
        log: logger('test-prewarm'),
        perfLog: logger('test-prewarm-perf'),
      });

      assert.deepEqual(
        prerenderedModuleUrls.sort(),
        [helperModule, `${dottedModule}.gts`].sort(),
        'only module deps were warmed; the markdown and image files were not',
      );
    });
  });
});
