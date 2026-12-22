import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  baseRealm,
  IndexWriter,
  insertPermissions,
  rri,
  shadowIndexPriority,
  Worker,
  type ErrorEntry,
  type ModuleDefinitionResult,
  type Prerenderer,
  type QueuePublisher,
  type Realm,
  type VirtualNetwork,
} from '@cardstack/runtime-common';
import {
  enableShadowIndex,
  SHADOW_INDEX_JOB_TIMEOUT_SEC,
  shadowIndexConcurrencyGroup,
} from '@cardstack/runtime-common/jobs/shadow-index';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import {
  PgQueuePublisher,
  PgQueueRunner,
  type PgAdapter,
} from '@cardstack/postgres';
import {
  createVirtualNetwork,
  realmSecretSeed,
  realmServerTestMatrix,
  setupPermissionedRealmsCached,
  testCreatePrerenderAuth,
  testRealmServerMatrixUsername,
  waitUntil,
} from './helpers/index.ts';

const clinic = 'http://127.0.0.1:4445/clinic/';
const zoo = 'http://127.0.0.1:4446/zoo/';
const clinicOwner = '@node-test_realm:localhost';
const zooOwner = '@test_realm:localhost';
const VERSION = 'test-version';

interface ModuleRow {
  url: string;
  file_alias: string;
  builder: string;
  indexer_version: string;
  resolved_realm_url: string;
  cache_scope: string;
  auth_user_id: string;
  definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
  deps: string[];
  error_doc: ErrorEntry | null;
  created_at: string;
}

module(basename(import.meta.filename), function (hooks) {
  let realm: Realm;
  let dbAdapter: PgAdapter;
  let publisher: QueuePublisher;
  let virtualNetwork: VirtualNetwork;
  let fetched: string[];
  let nodeDefinitions: NodeDefinitions;

  setupPermissionedRealmsCached(hooks, {
    realms: [
      {
        realmURL: clinic,
        permissions: {
          '*': ['read'],
          [clinicOwner]: ['read', 'write', 'realm-owner'],
        },
        fileSystem: {
          'address.gts': `
            import { contains, field, FieldDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Address extends FieldDef {
              @field city = contains(StringField);
            }
          `,
          'person.gts': `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            import { Address } from "./address";
            export class Person extends CardDef {
              static displayName = "Person";
              @field firstName = contains(StringField);
              @field address = contains(Address);
            }
          `,
          'patient.gts': `
            import { Animal } from "${zoo}animal";
            export class Patient extends Animal {
              static displayName = "Patient";
            }
          `,
          'unparsable.gts': `
            import { CardDef } from "@cardstack/base/card-api";
            export class Unparsable extends CardDef {
          `,
          'orphan.gts': `
            import { Parent } from "./parent";
            export class Orphan extends Parent {}
          `,
        },
      },
      {
        realmURL: zoo,
        permissions: {
          '*': ['read'],
          [zooOwner]: ['read', 'write', 'realm-owner'],
        },
        fileSystem: {
          'animal.gts': `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Animal extends CardDef {
              static displayName = "Animal";
              @field species = contains(StringField);
            }
          `,
        },
      },
    ],
    onRealmSetup(args) {
      realm = args.realms[0].realm;
      dbAdapter = args.dbAdapter;
      publisher = new PgQueuePublisher(dbAdapter);
    },
  });

  hooks.beforeEach(async function () {
    virtualNetwork = createVirtualNetwork();
    // A deployed realm server's database lists the base realm. The test
    // stack's base realm is in another database.
    await insertPermissions(dbAdapter, new URL(baseRealm.url), {
      '*': ['read'],
      '@base_realm:localhost': ['read', 'realm-owner'],
    });
    fetched = [];
    nodeDefinitions = makeNodeDefinitions();
  });

  hooks.afterEach(function () {
    enableShadowIndex(false);
  });

  // Reads public realms, noting what is read and as whom.
  function makeNodeDefinitions(indexerVersion = VERSION): NodeDefinitions {
    return new NodeDefinitions({
      dbAdapter,
      virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion,
      async getAuthedFetch({ realmUsername }) {
        return (async (input: URL, init?: RequestInit) => {
          fetched.push(`${realmUsername} ${input.href}`);
          return await virtualNetwork.fetch(input, init);
        }) as typeof globalThis.fetch;
      },
    });
  }

  async function rows(builder: 'tab' | 'node'): Promise<ModuleRow[]> {
    return (await dbAdapter.execute(
      `SELECT * FROM modules WHERE builder = $1 ORDER BY url, indexer_version`,
      { bind: [builder] },
    )) as unknown as ModuleRow[];
  }

  async function nodeRow(url: string): Promise<ModuleRow | undefined> {
    return (await rows('node')).find((row) => row.url === url);
  }

  function definitionIn(row: ModuleRow | undefined, name: string) {
    let entry = Object.entries(row?.definitions ?? {}).find(([key]) =>
      key.endsWith(`/${name}`),
    )?.[1];
    return entry?.type === 'definition' ? entry : undefined;
  }

  test('builds entries beside the tab entries, which it leaves as they are', async function (assert) {
    let tabBefore = await rows('tab');
    let tab = tabBefore.find((row) => row.url === `${clinic}person.gts`);
    assert.ok(tab, 'indexing the realm built a tab entry');

    let built = await nodeDefinitions.build([
      `${clinic}address.gts`,
      `${clinic}person.gts`,
    ]);
    assert.strictEqual(built.errors, 0, 'no errors');
    assert.strictEqual(built.failed, 0, 'no failures');

    let node = await nodeRow(`${clinic}person.gts`);
    assert.strictEqual(node?.indexer_version, VERSION);
    for (let column of [
      'file_alias',
      'resolved_realm_url',
      'cache_scope',
      'auth_user_id',
    ] as const) {
      assert.strictEqual(node?.[column], tab?.[column], `same ${column}`);
    }
    assert.deepEqual(
      Object.keys(node!.definitions),
      Object.keys(tab!.definitions),
      'its definitions are keyed as the tab entry’s are',
    );
    let nodePerson = definitionIn(node, 'Person')!;
    let tabPerson = definitionIn(tab, 'Person')!;
    assert.deepEqual(nodePerson.types, tabPerson.types, 'same types');
    assert.strictEqual(nodePerson.moduleURL, tabPerson.moduleURL);
    assert.deepEqual(nodePerson.definition.codeRef, {
      module: rri(`${clinic}person`),
      name: 'Person',
    });
    assert.deepEqual(
      Object.keys(nodePerson.definition.fields).sort(),
      Object.keys(tabPerson.definition.fields).sort(),
      'same fields',
    );
    assert.deepEqual(
      definitionIn(await nodeRow(`${clinic}address.gts`), 'Address')?.types,
      [],
      'a field records no types',
    );
    assert.true(
      node!.deps.includes(`${clinic}address`),
      'its deps name the module it takes a field type from',
    );
    assert.true(
      node!.deps.includes(`${baseRealm.url}card-api`),
      'and a base realm module, spelled as a tab entry spells it',
    );
    assert.false(node!.deps.includes(`${clinic}person`), 'but not itself');

    assert.deepEqual(await rows('tab'), tabBefore, 'tab entries are unchanged');
  });

  test('an edit to a dependency removes the entries that reach it, and the next build reads the edit', async function (assert) {
    let modules = [`${clinic}address.gts`, `${clinic}person.gts`];
    await nodeDefinitions.build([...modules, `${clinic}patient.gts`]);
    let unrelated = await nodeRow(`${clinic}patient.gts`);
    assert.ok(await nodeRow(`${clinic}person.gts`), 'an entry before the edit');

    await realm.write(
      'address.gts',
      `
        import { contains, field, FieldDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Address extends FieldDef {
          @field city = contains(StringField);
          @field postcode = contains(StringField);
        }
      `,
    );
    await realm.indexing();
    assert.notOk(await nodeRow(`${clinic}address.gts`), 'the edited module');
    assert.notOk(await nodeRow(`${clinic}person.gts`), 'and its dependent');
    assert.deepEqual(
      await nodeRow(`${clinic}patient.gts`),
      unrelated,
      'a module that does not reach it keeps its entry',
    );

    let tabBefore = await rows('tab');
    await nodeDefinitions.build(modules);
    let person = definitionIn(await nodeRow(`${clinic}person.gts`), 'Person');
    assert.ok(person, 'the dependent is built again');
    let address = definitionIn(
      await nodeRow(`${clinic}address.gts`),
      'Address',
    );
    assert.true(
      Object.keys(address!.definition.fields).includes('postcode'),
      'the edited module’s entry has the new field',
    );
    assert.deepEqual(await rows('tab'), tabBefore, 'tab entries are unchanged');
  });

  test('a module that does not parse, or imports one that does not exist, stores its error', async function (assert) {
    let built = await nodeDefinitions.build([
      `${clinic}unparsable.gts`,
      `${clinic}orphan.gts`,
    ]);
    assert.strictEqual(built.errors, 2, 'both are errors');

    let unparsable = await nodeRow(`${clinic}unparsable.gts`);
    assert.strictEqual(unparsable?.error_doc?.type, 'module-error');
    assert.strictEqual(unparsable?.error_doc?.error.status, 406);
    assert.deepEqual(unparsable?.definitions, {});

    let orphan = await nodeRow(`${clinic}orphan.gts`);
    assert.strictEqual(orphan?.error_doc?.error.status, 404);
    assert.true(
      orphan?.error_doc?.error.message.includes(`${clinic}parent`),
      'the error names the missing module',
    );
    assert.true(orphan?.deps.includes(`${clinic}parent`), 'and so do its deps');

    await realm.write(
      'parent.gts',
      `
        import { CardDef } from "@cardstack/base/card-api";
        export class Parent extends CardDef {}
      `,
    );
    await realm.indexing();
    assert.notOk(
      await nodeRow(`${clinic}orphan.gts`),
      'creating the missing module removes the error',
    );
    await nodeDefinitions.build([`${clinic}orphan.gts`]);
    assert.ok(
      definitionIn(await nodeRow(`${clinic}orphan.gts`), 'Orphan'),
      'and the next build finds it',
    );
  });

  test('a module that does not exist stores nothing', async function (assert) {
    let built = await nodeDefinitions.build([`${clinic}nowhere.gts`]);
    assert.deepEqual(built, { entries: 0, errors: 0, failed: 0 });
    assert.deepEqual(await rows('node'), []);
  });

  test('a definition another realm owns is built as that realm and kept under its key', async function (assert) {
    await nodeDefinitions.build([`${clinic}patient.gts`]);
    let animal = await nodeRow(`${zoo}animal.gts`);
    assert.strictEqual(animal?.resolved_realm_url, zoo);
    assert.ok(definitionIn(animal, 'Animal'), 'the other realm has its entry');
    let zooReads = fetched.filter((read) => read.includes(zoo));
    assert.true(zooReads.length > 0, 'the other realm was read');
    assert.true(
      zooReads.every((read) => read.startsWith('test_realm ')),
      'only as its own owner',
    );
    assert.deepEqual(
      definitionIn(await nodeRow(`${clinic}patient.gts`), 'Patient')?.types,
      [
        `${clinic}patient/Patient`,
        `${zoo}animal/Animal`,
        '@cardstack/base/card-api/CardDef',
      ],
    );

    await nodeDefinitions.build([`${clinic}person.gts`, `${zoo}animal.gts`]);
    assert.deepEqual(
      await nodeRow(`${zoo}animal.gts`),
      animal,
      'an entry already in place is used as it is',
    );
  });

  test('a definition in a realm the importing realm may not read is an error', async function (assert) {
    await insertPermissions(dbAdapter, new URL(zoo), { '*': [] });
    await nodeDefinitions.build([`${clinic}patient.gts`]);
    let patient = await nodeRow(`${clinic}patient.gts`);
    assert.strictEqual(patient?.error_doc?.error.status, 404);
    assert.deepEqual(
      fetched.filter((read) => read.startsWith('node-test_realm ' + zoo)),
      [],
      'the importing realm’s owner never reads it',
    );
    assert.deepEqual(patient?.definitions, {});
  });

  test('an entry another version built is not used, and is deleted once it is old', async function (assert) {
    await makeNodeDefinitions('older').build([`${clinic}address.gts`]);
    await nodeDefinitions.build([`${clinic}address.gts`]);
    let versions = async () =>
      (await rows('node'))
        .filter((row) => row.url === `${clinic}address.gts`)
        .map((row) => row.indexer_version);
    assert.deepEqual(await versions(), ['older', VERSION], 'each has its own');

    await nodeDefinitions.deleteOtherVersions(clinic);
    assert.deepEqual(
      await versions(),
      ['older', VERSION],
      'a recent one may belong to a process still running',
    );
    await dbAdapter.execute(
      `UPDATE modules SET created_at = created_at::bigint - 90000000`,
    );
    await nodeDefinitions.deleteOtherVersions(clinic);
    assert.deepEqual(await versions(), [VERSION]);
  });

  module('in a shadow_index job', function () {
    async function runShadowJob(withDefinitions: boolean) {
      let runner = new PgQueueRunner({
        adapter: dbAdapter,
        workerId: 'node-definitions-test-worker',
        priority: shadowIndexPriority,
      });
      let worker = new Worker({
        indexWriter: new IndexWriter(dbAdapter),
        queue: runner,
        dbAdapter,
        queuePublisher: publisher,
        virtualNetwork,
        matrixURL: realmServerTestMatrix.url,
        matrixServerName: 'localhost',
        secretSeed: realmSecretSeed,
        realmServerMatrixUsername: testRealmServerMatrixUsername,
        prerenderer: {} as Prerenderer,
        createPrerenderAuth: testCreatePrerenderAuth,
        shadowIndexOnly: true,
        createNodeDefinitions: withDefinitions
          ? ({ getAuthedFetch }) =>
              new NodeDefinitions({
                dbAdapter,
                virtualNetwork,
                matrixServerName: 'localhost',
                getAuthedFetch,
                indexerVersion: VERSION,
              })
          : undefined,
      });
      await worker.run();
      try {
        let job = await publisher.publish<unknown>({
          jobType: 'shadow_index',
          concurrencyGroup: shadowIndexConcurrencyGroup(clinic),
          priority: shadowIndexPriority,
          timeout: SHADOW_INDEX_JOB_TIMEOUT_SEC,
          args: {
            realmURL: clinic,
            urls: [`${clinic}person.gts`],
            spawningIndexPasses: [],
            coalescedPublishes: null,
            droppedUrls: null,
          },
        });
        await waitUntil(
          async () => {
            let [{ status }] = (await dbAdapter.execute(
              `SELECT status FROM jobs WHERE id = $1`,
              { bind: [job.id] },
            )) as { status: string }[];
            return status === 'resolved';
          },
          { timeout: 30000, timeoutMessage: 'the shadow job did not finish' },
        );
      } finally {
        await runner.destroy();
      }
    }

    test('builds the modules it is given when the worker builds Node definitions', async function (assert) {
      await runShadowJob(true);
      assert.ok(definitionIn(await nodeRow(`${clinic}person.gts`), 'Person'));
    });

    test('builds nothing otherwise', async function (assert) {
      await runShadowJob(false);
      assert.deepEqual(await rows('node'), []);
    });
  });
});
