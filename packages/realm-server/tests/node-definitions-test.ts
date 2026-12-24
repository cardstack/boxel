import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  baseRealm,
  CachingDefinitionLookup,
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
import type { ResolvedDefinition } from '@cardstack/runtime-common/definition-resolver/types';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import {
  PgQueuePublisher,
  PgQueueRunner,
  type PgAdapter,
} from '@cardstack/postgres';
import sinon from 'sinon';
import { ModuleCacheInvalidationListener } from '../lib/module-cache-invalidation-listener.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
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
const vault = 'http://127.0.0.1:4447/vault/';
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
  // Called before each read, which it answers when it returns a response.
  let onFetch: ((url: string) => Promise<Response | undefined>) | undefined;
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
          'unserved.gts': `
            import { Skill } from "@cardstack/skills/skill";
            export class Unserved extends Skill {}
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
      {
        realmURL: vault,
        permissions: {
          [clinicOwner]: ['read', 'write', 'realm-owner'],
          '@reader:localhost': ['read'],
        },
        fileSystem: {
          'secret.gts': `
            import { CardDef } from "@cardstack/base/card-api";
            export class Secret extends CardDef {}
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
    onFetch = undefined;
    nodeDefinitions = makeNodeDefinitions();
  });

  hooks.afterEach(function () {
    sinon.restore();
    enableShadowIndex(false);
  });

  // Reads public realms, noting what is read and as whom.
  function makeNodeDefinitions(indexerVersion = VERSION): NodeDefinitions {
    return new NodeDefinitions({
      dbAdapter,
      virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion,
      lookupIconModuleIR: lookupPlatformIconModuleIR,
      async getAuthedFetch({ realmUsername }) {
        return (async (input: URL, init?: RequestInit) => {
          fetched.push(`${realmUsername} ${input.href}`);
          let answer = await onFetch?.(input.href);
          if (answer) {
            return answer;
          }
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

  test('a JavaScript computed field is stored as its translation, and the module of a function it calls is a dep', async function (assert) {
    let sources: Record<string, string> = {
      [`${clinic}fees.ts`]: `
        export const withFee = (amount: number) => amount + 5;
      `,
      [`${clinic}visit.gts`]: `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import NumberField from "@cardstack/base/number";
        import { withFee } from "./fees";
        export class Visit extends CardDef {
          @field price = contains(NumberField);
          @field total = contains(NumberField, {
            computeVia: function (this: Visit) {
              return withFee(this.price);
            },
          });
        }
      `,
    };
    onFetch = async (url) =>
      sources[url]
        ? new Response(sources[url], {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let built = await nodeDefinitions.build([`${clinic}visit.gts`]);
    assert.strictEqual(built.errors, 0, 'no errors');

    let row = await nodeRow(`${clinic}visit.gts`);
    let visit = definitionIn(row, 'Visit')!.definition as ResolvedDefinition;
    assert.deepEqual(visit.translation, {
      status: 'translated',
      fields: ['total'],
    });
    let { computed } = visit.fieldDefs[visit.fields.total];
    assert.strictEqual(computed?.source, 'helper_withFee(.price)');
    assert.deepEqual(computed?.reads, ['price']);
    assert.deepEqual(Object.keys(visit.helpers), ['helper_withFee']);
    assert.true(
      row!.deps.includes(`${clinic}fees`),
      'so an edit to the function rebuilds the entry',
    );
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

  test('a definition holds its icon, and one the platform does not have is an error', async function (assert) {
    let source = (icon: string) => `
      import { CardDef } from "@cardstack/base/card-api";
      import Icon from "@cardstack/boxel-icons/${icon}";
      export class Iconic extends CardDef {
        static icon = Icon;
      }
    `;
    let sources: Record<string, string> = {
      [`${clinic}iconic.gts`]: source('captions'),
      [`${clinic}iconless.gts`]: source('no-such-icon'),
    };
    onFetch = async (url) =>
      sources[url]
        ? new Response(sources[url], {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let built = await nodeDefinitions.build(Object.keys(sources));
    assert.strictEqual(built.errors, 1, 'one error');
    assert.strictEqual(built.failed, 0, 'no failures');

    let iconic = await nodeRow(`${clinic}iconic.gts`);
    let { icon } = definitionIn(iconic, 'Iconic')!
      .definition as ResolvedDefinition;
    assert.strictEqual(icon?.kind, 'literal');
    let svg = icon?.kind === 'literal' ? icon.svg : '';
    assert.true(svg.startsWith('<svg'), 'its markup');
    assert.deepEqual(
      iconic!.deps.filter((dep) => dep.includes('boxel-icons')),
      [],
      'the icon’s module is not a dep',
    );

    let iconless = await nodeRow(`${clinic}iconless.gts`);
    assert.strictEqual(
      iconless?.error_doc?.error.status,
      500,
      'it does not read as the module itself being missing',
    );
    assert.true(
      iconless?.error_doc?.error.message.includes(
        '@cardstack/boxel-icons/no-such-icon',
      ),
      'the error names the icon',
    );
  });

  test('a definition holds its formulas and the helpers they reach, whose module is a dep', async function (assert) {
    let sources: Record<string, string> = {
      [`${clinic}money.gts`]: `
        import { fx, jq } from "@cardstack/bxl";
        export const half = jq\`def half(x): x / 2;\`;
        export const netOf = fx\`def netOf(amount; pct): amount - half(amount * pct / 100);\`;
      `,
      [`${clinic}invoice.gts`]: `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import NumberField from "@cardstack/base/number";
        import { bxl } from "@cardstack/bxl";
        import { half, netOf } from "./money";
        export class Invoice extends CardDef {
          @field subtotal = contains(NumberField);
          @field net = contains(NumberField, {
            computeVia: bxl.with({ half, netOf })\`netOf(Subtotal; 10)\`,
          });
        }
      `,
    };
    onFetch = async (url) =>
      sources[url]
        ? new Response(sources[url], {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let built = await nodeDefinitions.build([`${clinic}invoice.gts`]);
    assert.strictEqual(built.errors, 0, 'no errors');
    assert.strictEqual(built.failed, 0, 'no failures');

    let row = await nodeRow(`${clinic}invoice.gts`);
    let invoice = definitionIn(row, 'Invoice')!
      .definition as ResolvedDefinition;
    assert.deepEqual(invoice.translation, { status: 'authored' });
    let { computed } = invoice.fieldDefs[invoice.fields.net];
    assert.deepEqual(computed, {
      mode: 'tag',
      source: 'netOf(Subtotal; 10)',
      with: { half: 'half', netOf: 'netOf' },
      reads: ['subtotal'],
    });
    assert.deepEqual(invoice.helpers, {
      half: {
        defined: { module: rri(`${clinic}money`), name: 'half' },
        mode: 'jq',
        source: 'def half(x): x / 2;',
        calls: [],
      },
      netOf: {
        defined: { module: rri(`${clinic}money`), name: 'netOf' },
        mode: 'fx',
        source: 'def netOf(amount; pct): amount - half(amount * pct / 100);',
        calls: ['half'],
      },
    });
    assert.true(
      row!.deps.includes(`${clinic}money`),
      'the module that declares the helpers is a dep',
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

  test('a module of a realm created since the last build is found', async function (assert) {
    let [owner] = (await dbAdapter.execute(
      `SELECT * FROM realm_user_permissions WHERE realm_url = $1 AND realm_owner`,
      { bind: [zoo] },
    )) as { username: string }[];
    assert.strictEqual(owner.username, zooOwner);
    await dbAdapter.execute(
      `DELETE FROM realm_user_permissions WHERE realm_url = $1`,
      { bind: [zoo] },
    );
    await nodeDefinitions.build([`${clinic}address.gts`]);

    await insertPermissions(dbAdapter, new URL(zoo), {
      '*': ['read'],
      [zooOwner]: ['read', 'write', 'realm-owner'],
    });
    await nodeDefinitions.build([`${clinic}patient.gts`]);
    let patient = await nodeRow(`${clinic}patient.gts`);
    assert.true(patient?.deps.includes(`${zoo}animal`), 'it is a dep');
    assert.true(
      definitionIn(patient, 'Patient')?.types.includes(`${zoo}animal/Animal`),
    );
  });

  test('a realm whose owner is on another homeserver is not read', async function (assert) {
    // The same localpart as an account on this server's homeserver.
    await dbAdapter.execute(
      `UPDATE realm_user_permissions SET username = '@test_realm:elsewhere.example' WHERE realm_url = $1 AND realm_owner`,
      { bind: [zoo] },
    );
    let built = await nodeDefinitions.build([
      `${clinic}patient.gts`,
      `${zoo}animal.gts`,
    ]);
    assert.deepEqual(
      built,
      { entries: 1, errors: 0, failed: 1 },
      'its own module is not built',
    );
    assert.deepEqual(
      fetched.filter((read) => read.includes(zoo)),
      [],
      'nobody reads it',
    );
    let patient = await nodeRow(`${clinic}patient.gts`);
    assert.strictEqual(patient?.error_doc, null);
    assert.notOk(
      definitionIn(patient, 'Patient')?.types.includes(`${zoo}animal/Animal`),
      'a definition that builds on it does not have it as an ancestor',
    );
  });

  test('modules that no realm holds make a run read the realms again at most once', async function (assert) {
    let source = ['a', 'b', 'c']
      .map(
        (name) => `
          import { ${name}Base } from "https://cdn.example/${name}";
          export class ${name}Card extends ${name}Base {}
        `,
      )
      .join('\n');
    onFetch = async (url) =>
      url === `${clinic}outside.gts`
        ? new Response(source, {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    await nodeDefinitions.build([`${clinic}address.gts`]);
    // So that the list read above is older than the next run.
    await new Promise((resolve) => setTimeout(resolve, 5));
    let execute = sinon.spy(dbAdapter, 'execute');
    let built = await nodeDefinitions.build([`${clinic}outside.gts`]);
    assert.deepEqual(built, { entries: 1, errors: 0, failed: 0 });
    assert.strictEqual(
      execute
        .getCalls()
        .filter(({ args: [sql] }) =>
          /FROM realm_user_permissions\s+WHERE realm_owner = true/.test(sql),
        ).length,
      1,
    );
  });

  test('a module belongs to the innermost realm that holds it', async function (assert) {
    await insertPermissions(dbAdapter, new URL('http://127.0.0.1:4445/'), {
      '*': ['read'],
      [zooOwner]: ['read', 'realm-owner'],
    });
    // Rewritten, so that the outer realm is the first the database lists.
    await dbAdapter.execute(
      `UPDATE realm_user_permissions SET realm_url = realm_url WHERE realm_url = $1`,
      { bind: [clinic] },
    );
    await nodeDefinitions.build([`${clinic}address.gts`]);
    let address = await nodeRow(`${clinic}address.gts`);
    assert.strictEqual(address?.resolved_realm_url, clinic);
  });

  test('an import from a realm this server does not serve is not an exception', async function (assert) {
    let built = await nodeDefinitions.build([`${clinic}unserved.gts`]);
    assert.deepEqual(built, { entries: 1, errors: 0, failed: 0 });
    let unserved = await nodeRow(`${clinic}unserved.gts`);
    assert.strictEqual(unserved?.error_doc, null);
    assert.deepEqual(unserved?.deps, []);
  });

  test('a read that gets no answer is tried once more, and stores nothing if it still gets none', async function (assert) {
    let answers = 0;
    let noAnswer = () => new Response('', { status: 503 });
    onFetch = async (url) =>
      url === `${clinic}address.gts` && answers++ === 0
        ? noAnswer()
        : undefined;
    let built = await nodeDefinitions.build([`${clinic}address.gts`]);
    assert.strictEqual(built.errors + built.failed, 0);
    assert.ok(definitionIn(await nodeRow(`${clinic}address.gts`), 'Address'));

    onFetch = async (url) =>
      url === `${zoo}animal.gts` ? noAnswer() : undefined;
    assert.deepEqual(await nodeDefinitions.build([`${clinic}patient.gts`]), {
      entries: 0,
      errors: 0,
      failed: 1,
    });
    assert.notOk(await nodeRow(`${clinic}patient.gts`));
  });

  test('a build that another process invalidates is discarded and built again', async function (assert) {
    let listener = new ModuleCacheInvalidationListener({
      dbAdapter,
      definitionLookup: nodeDefinitions.lookup,
    });
    await listener.start();
    try {
      let edited = false;
      onFetch = async (url) => {
        if (url !== `${clinic}address.gts` || edited) {
          return undefined;
        }
        edited = true;
        // The build gets the source it asked for, and the edit lands before
        // it can store what it made of it.
        let before = await virtualNetwork.fetch(url, {
          headers: { Accept: 'application/vnd.card+source' },
        });
        let source = await before.text();
        let generation = nodeDefinitions.lookup.definitionGeneration();
        await realm.write(
          'address.gts',
          source.replace(
            '@field city',
            '@field postcode = contains(StringField);\n@field city',
          ),
        );
        await waitUntil(
          async () =>
            nodeDefinitions.lookup.definitionGeneration() > generation,
          { timeoutMessage: 'the build did not hear of the edit' },
        );
        return new Response(source, {
          headers: { 'content-type': 'application/vnd.card+source' },
        });
      };
      let built = await nodeDefinitions.build([`${clinic}address.gts`]);
      assert.true(edited, 'the module was edited during its build');
      assert.strictEqual(built.errors + built.failed, 0);
      let address = definitionIn(
        await nodeRow(`${clinic}address.gts`),
        'Address',
      );
      assert.true(
        Object.keys(address!.definition.fields).includes('postcode'),
        'the entry stored has the edit',
      );
    } finally {
      await listener.shutDown();
    }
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
    // Runs `during` with a shadow-index worker claiming jobs.
    async function withShadowWorker(
      withDefinitions: boolean,
      during: () => Promise<void>,
    ) {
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
                lookupIconModuleIR: lookupPlatformIconModuleIR,
              })
          : undefined,
      });
      await worker.run();
      try {
        await during();
      } finally {
        await runner.destroy();
      }
    }

    // Waits until a shadow job has run, and none is left to.
    async function shadowJobsDone() {
      await waitUntil(
        async () => {
          let jobs = (await dbAdapter.execute(
            `SELECT status FROM jobs WHERE job_type = 'shadow_index'`,
          )) as { status: string }[];
          return (
            jobs.length > 0 && jobs.every(({ status }) => status === 'resolved')
          );
        },
        { timeout: 30000, timeoutMessage: 'the shadow job did not finish' },
      );
    }

    async function runShadowJob(
      withDefinitions: boolean,
      realmURL = clinic,
      url = `${clinic}person.gts`,
    ) {
      await withShadowWorker(withDefinitions, async () => {
        await publisher.publish<unknown>({
          jobType: 'shadow_index',
          concurrencyGroup: shadowIndexConcurrencyGroup(realmURL),
          priority: shadowIndexPriority,
          timeout: SHADOW_INDEX_JOB_TIMEOUT_SEC,
          args: {
            realmURL,
            urls: [url],
            spawningIndexPasses: [],
            coalescedPublishes: null,
            droppedUrls: null,
          },
        });
        await shadowJobsDone();
      });
    }

    async function latestCommit(): Promise<number> {
      let [{ latest }] = (await dbAdapter.execute(
        `SELECT max(generation) AS latest FROM realm_index_commits WHERE realm_url = $1`,
        { bind: [clinic] },
      )) as { latest: number | null }[];
      return latest ?? 0;
    }

    // Holds back what the realm drops once an index pass has committed until
    // that pass's shadow job is done: the order in which the drop could take
    // what the job built.
    async function dropAfterShadowJob(
      method: 'invalidate' | 'clearRealmDefinitions',
    ): Promise<{ held(): number }> {
      let before = await latestCommit();
      let held = 0;
      let original = CachingDefinitionLookup.prototype[method] as (
        ...args: unknown[]
      ) => Promise<unknown>;
      sinon
        .stub(CachingDefinitionLookup.prototype, method)
        .callsFake(async function (
          this: CachingDefinitionLookup,
          ...args: unknown[]
        ) {
          if ((await latestCommit()) > before) {
            held++;
            await shadowJobsDone();
          }
          return await original.apply(this, args);
        } as never);
      return { held: () => held };
    }

    test('the entries it builds outlive the index pass that asked for them', async function (assert) {
      await nodeDefinitions.build([`${clinic}person.gts`]);
      enableShadowIndex(true);
      let drop = await dropAfterShadowJob('invalidate');
      await withShadowWorker(true, async () => {
        await realm.write(
          'address.gts',
          `
            import { contains, field, FieldDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            export class Address extends FieldDef {
              @field postcode = contains(StringField);
            }
          `,
        );
        await realm.indexing();
        await realm.incrementalIndexing();
        await shadowJobsDone();
      });
      assert.true(drop.held() > 0, 'the realm dropped entries after the job');
      assert.deepEqual(
        Object.keys(
          definitionIn(await nodeRow(`${clinic}address.gts`), 'Address')
            ?.definition.fields ?? {},
        ),
        ['postcode'],
        'the edited module has an entry with the edit',
      );
      assert.notOk(
        await nodeRow(`${clinic}person.gts`),
        'its dependent, which the pass did not index, waits for its next build',
      );
      assert.notOk(
        (await rows('tab')).find((row) => row.url === `${clinic}address.gts`),
        'the tab entry is dropped as before',
      );
    });

    test('an entry built before the pass committed is built again', async function (assert) {
      await nodeDefinitions.build([`${clinic}address.gts`]);
      let built = await nodeRow(`${clinic}address.gts`);
      await nodeDefinitions.build([`${clinic}address.gts`], {
        notBefore: Number(built!.created_at),
      });
      assert.deepEqual(await nodeRow(`${clinic}address.gts`), built);
      await nodeDefinitions.build([`${clinic}address.gts`], {
        notBefore: Number(built!.created_at) + 1,
      });
      assert.true(
        Number((await nodeRow(`${clinic}address.gts`))!.created_at) >
          Number(built!.created_at),
      );
    });

    test('the entries it builds outlive a full reindex', async function (assert) {
      await nodeDefinitions.build([`${zoo}animal.gts`, `${clinic}person.gts`]);
      let animal = await nodeRow(`${zoo}animal.gts`);
      enableShadowIndex(true);
      let drop = await dropAfterShadowJob('clearRealmDefinitions');
      await withShadowWorker(true, async () => {
        await realm.reindex();
        await shadowJobsDone();
      });
      assert.true(drop.held() > 0, 'the realm dropped entries after the job');
      assert.ok(
        definitionIn(await nodeRow(`${clinic}person.gts`), 'Person'),
        'the reindexed module has an entry',
      );
      assert.deepEqual(
        await nodeRow(`${zoo}animal.gts`),
        animal,
        'another realm’s entry is left alone',
      );
    });

    test('a shared realm’s entry has the key its tab entry has', async function (assert) {
      await runShadowJob(true, vault, `${vault}secret.gts`);
      let node = await nodeRow(`${vault}secret.gts`);
      let tab = (await rows('tab')).find(
        (row) => row.url === `${vault}secret.gts`,
      );
      assert.ok(definitionIn(node, 'Secret'), 'it was read as its owner');
      assert.strictEqual(tab?.cache_scope, 'realm-auth');
      assert.strictEqual(node?.cache_scope, tab?.cache_scope);
      assert.strictEqual(node?.auth_user_id, tab?.auth_user_id);
      assert.strictEqual(node?.resolved_realm_url, tab?.resolved_realm_url);
    });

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
