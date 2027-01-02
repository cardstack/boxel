import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';

import {
  baseRealm,
  CachingDefinitionLookup,
  IndexWriter,
  insertPermissions,
  logger,
  rri,
  shadowIndexPriority,
  Worker,
  type CodeRef,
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
import { computeContentHash } from '@cardstack/runtime-common/content-hash';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';
import { NODE_INDEX_CHANNEL } from '@cardstack/runtime-common/node-index-log';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import { definitionTrust } from '@cardstack/runtime-common/node-definitions/definition-trust';
import {
  DEFINITION_CODES,
  FIELD_CODES,
  definitionHash,
  operationsHash,
} from '@cardstack/runtime-common/node-definitions/definition-hashes';
import {
  PgQueuePublisher,
  PgQueueRunner,
  type PgAdapter,
} from '@cardstack/postgres';
import sinon from 'sinon';
import { ModuleCacheInvalidationListener } from '../lib/module-cache-invalidation-listener.ts';
import { NodeDefinitionPool } from '../lib/node-definition-pool.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import {
  createVirtualNetwork,
  getTestPrerenderer,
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
const baseCardKey = '@cardstack/base/card-api/CardDef';
const clinicOwner = '@node-test_realm:localhost';
const zooOwner = '@test_realm:localhost';
const VERSION = 'test-version';

const addressSource = `
  import { contains, field, FieldDef } from "@cardstack/base/card-api";
  import StringField from "@cardstack/base/string";
  export class Address extends FieldDef {
    @field city = contains(StringField);
  }
`;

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
          'address.gts': addressSource,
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
          'visit.gts': `
            import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            import { Person } from "./person";
            export class Visit extends CardDef {
              static displayName = "Visit";
              @field reason = contains(StringField);
              @field person = linksTo(Person, { searchable: true });
            }
          `,
          'clock.gts': `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import NumberField from "@cardstack/base/number";
            export class Clock extends CardDef {
              static displayName = "Clock";
              @field now = contains(NumberField, {
                computeVia: function () { return Date.now(); },
              });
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
          'pet.gts': `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            class Creature extends CardDef {
              @field nickname = contains(StringField);
            }
            export class Pet extends Creature {
              static displayName = "Pet";
            }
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

  hooks.afterEach(async function () {
    sinon.restore();
    enableShadowIndex(false);
    // A publisher that has published keeps a loop running until it is
    // destroyed, which would outlive this module. There is none when the first
    // test's realm setup failed.
    await publisher?.destroy();
  });

  // Reads public realms, noting what is read and as whom.
  function makeNodeDefinitions(
    indexerVersion = VERSION,
    pool?: Partial<Pick<NodeDefinitionPool, 'parseModule' | 'resolveModule'>>,
  ): NodeDefinitions {
    return new NodeDefinitions({
      dbAdapter,
      virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion,
      lookupIconModuleIR: lookupPlatformIconModuleIR,
      parseModule: pool?.parseModule,
      resolveModule: pool?.resolveModule,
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

  test('a module too large to read rejects only the definitions that use what it exports', async function (assert) {
    let sources: Record<string, string> = {
      [`${clinic}bundle.ts`]: `export function format(price) { return price; }
export class Base {}
${'f(1);'.repeat(150_000)}`,
      [`${clinic}uses-bundle.gts`]: `
        import { CardDef, StringField, field, contains } from "@cardstack/base/card-api";
        import { format, Base } from "./bundle";
        export class Formats extends CardDef {
          @field price = contains(StringField);
          @field label = contains(StringField, {
            computeVia: function (this: Formats) { return format(this.price); },
          });
        }
        export class Extends extends Base {
          @field price = contains(StringField);
        }
        export class Plain extends CardDef {
          @field price = contains(StringField);
        }
      `,
    };
    onFetch = async (url) =>
      sources[url]
        ? new Response(sources[url], {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let built = await nodeDefinitions.build([`${clinic}uses-bundle.gts`]);
    assert.strictEqual(built.errors, 0, 'no errors');
    let row = await nodeRow(`${clinic}uses-bundle.gts`);
    assert.deepEqual(
      ['Formats', 'Extends', 'Plain'].map(
        (name) =>
          (definitionIn(row, name)!.definition as ResolvedDefinition)
            .translation.status,
      ),
      ['rejected', 'rejected', 'authored'],
    );
    assert.true(row!.deps.includes(`${clinic}bundle`), 'the bundle is a dep');
  });

  test('a definition holds its icon, and one the platform does not have is the 404 icon, as it is in a tab', async function (assert) {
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
    assert.strictEqual(built.errors, 0, 'no errors');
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
    let missing = definitionIn(iconless, 'Iconic')!
      .definition as ResolvedDefinition;
    let missingSvg = missing.icon?.kind === 'literal' ? missing.icon.svg : '';
    assert.true(
      missingSvg.includes('icon-tabler-error-404'),
      'the 404 icon’s markup',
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

  // A card whose computed field calls a function of another module, served
  // beside the clinic's files.
  const billSources: Record<string, string> = {
    [`${clinic}fees.ts`]: `
      export const withFee = (amount: number) => amount + 5;
    `,
    [`${clinic}bill.gts`]: `
      import { contains, field, CardDef } from "@cardstack/base/card-api";
      import NumberField from "@cardstack/base/number";
      import { withFee } from "./fees";
      export class Bill extends CardDef {
        @field price = contains(NumberField);
        @field total = contains(NumberField, {
          computeVia: function (this: Bill) {
            return withFee(this.price);
          },
        });
      }
    `,
  };

  function serveBill(url: string) {
    return billSources[url]
      ? new Response(billSources[url], {
          headers: {
            'content-type': 'application/vnd.card+source',
            'last-modified': 'Wed, 30 Dec 2026 00:00:00 GMT',
          },
        })
      : undefined;
  }

  test('builds the same entries, errors included, when it parses and resolves on worker threads', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let modules = [
      `${clinic}person.gts`,
      `${clinic}visit.gts`,
      `${clinic}clock.gts`,
      `${clinic}bill.gts`,
      `${clinic}patient.gts`,
      `${clinic}unparsable.gts`,
      `${clinic}orphan.gts`,
    ];
    let entries = async () =>
      (await rows('node')).map(({ url, definitions, deps, error_doc }) => ({
        url,
        definitions,
        deps,
        error_doc,
      }));

    let inProcess = await nodeDefinitions.build(modules);
    let expected = await entries();
    assert.strictEqual(inProcess.errors, 2, 'two modules hold an error');
    await dbAdapter.execute(`DELETE FROM modules WHERE builder = 'node'`);

    let pool = new NodeDefinitionPool({ threads: 1 });
    try {
      let threaded = await makeNodeDefinitions(VERSION, pool).build(modules);
      assert.deepEqual(threaded, inProcess, 'the same modules are built');
      assert.deepEqual(await entries(), expected, 'into the same entries');
      assert.strictEqual(
        pool.takeStats().threadFailures,
        0,
        'with no thread lost',
      );
    } finally {
      await pool.close();
    }
  });

  test('a module the index holds is read from the file it names, and only when that version is not in memory', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let fees = `${clinic}fees.ts`;
    let source = await (await serveBill(fees))!.text();
    let contentHash = computeContentHash(source);
    let asked: string[][] = [];
    let read = async (module: string, hash = contentHash) => {
      fetched = [];
      let found = await nodeDefinitions
        .definitionsFor(clinicOwner, {
          expected: [rri(`${clinic}bill`), rri(`${clinic}fees`)],
          readIndexed: async (modules) => {
            asked.push(modules);
            return new Map([
              [`${clinic}fees`, [{ url: fees, contentHash: hash }]],
            ]);
          },
        })
        .lookupModule(rri(module));
      return typeof found === 'string' ? found : found.source;
    };

    assert.strictEqual(await read(`${clinic}fees`), source);
    assert.deepEqual(
      fetched,
      [`node-test_realm ${fees}`],
      'it looks for no other extension',
    );
    assert.deepEqual(asked, [[`${clinic}bill`, `${clinic}fees`]]);

    assert.strictEqual(await read(`${clinic}fees`), source);
    assert.deepEqual(fetched, [], 'the version in memory is used');

    assert.strictEqual(await read(`${clinic}fees`, 'another'), source);
    assert.deepEqual(
      fetched,
      [`node-test_realm ${fees}`],
      'another version is read',
    );

    assert.strictEqual(await read(`${clinic}missing`), 'missing');
    assert.strictEqual(
      fetched.length,
      4,
      'one the index does not hold is looked for by each extension',
    );
  });

  test('a module of an archived realm is not read from memory', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let fees = `${clinic}fees.ts`;
    let contentHash = computeContentHash(await (await serveBill(fees))!.text());
    let read = async (definitions: NodeDefinitions) => {
      fetched = [];
      await definitions
        .definitionsFor(clinicOwner, {
          expected: [],
          readIndexed: async () =>
            new Map([[`${clinic}fees`, [{ url: fees, contentHash }]]]),
        })
        .lookupModule(rri(`${clinic}fees`));
      return fetched.length;
    };
    assert.strictEqual(await read(nodeDefinitions), 1);
    assert.strictEqual(await read(nodeDefinitions), 0);

    await dbAdapter.execute(
      `insert into realm_metadata (url, archived_at) values ($1, now())
       on conflict (url) do update set archived_at = now()`,
      { bind: [clinic] },
    );
    // What the process knows of realms is up to 30 seconds old.
    let clock = sinon.useFakeTimers({
      now: Date.now() + 60_000,
      toFake: ['Date'],
    });
    try {
      await assert.rejects(read(nodeDefinitions), /the realm answered 403/);
    } finally {
      clock.restore();
    }
  });

  test('a module in memory is not given to someone who can’t read its realm', async function (assert) {
    let url = `${vault}secret.gts`;
    let source = `export const secret = 1;`;
    let contentHash = computeContentHash(source);
    onFetch = async (asked) =>
      asked === url
        ? new Response(source, {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let read = async (userId: string) => {
      fetched = [];
      return await nodeDefinitions
        .definitionsFor(userId, {
          expected: [],
          readIndexed: async () =>
            new Map([[`${vault}secret`, [{ url, contentHash }]]]),
        })
        .lookupModule(rri(`${vault}secret`));
    };
    await read(clinicOwner);
    await read(clinicOwner);
    assert.deepEqual(fetched, [], 'the owner is given it from memory');
    assert.strictEqual(await read('@stranger:localhost'), 'missing');
  });

  test('a read permission granted since the realm was last asked about is found at once', async function (assert) {
    let url = `${vault}secret.gts`;
    onFetch = async (asked) =>
      asked === url
        ? new Response(`export const secret = 1;`, {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let guest = '@guest:localhost';
    let read = (userId: string) =>
      nodeDefinitions.definitionsFor(userId).lookupModule(rri(url));
    // Finding out how the realm is shared reads its permissions.
    await read(clinicOwner);
    await insertPermissions(dbAdapter, new URL(vault), { [guest]: ['read'] });
    assert.notStrictEqual(await read(guest), 'missing');
  });

  test('a class its module does not export is resolved again only when a module it comes from changes', async function (assert) {
    let creature: CodeRef = {
      type: 'ancestorOf',
      card: { module: rri(`${clinic}pet`), name: 'Pet' },
    };
    // Each stands for a batch of visits.
    let lookup = async () => {
      let read = await nodeDefinitions
        .definitionsFor(clinicOwner)
        .lookup(creature);
      if (!('definition' in read)) {
        throw new Error('it has a definition');
      }
      return { built: read.built, fields: Object.keys(read.definition.fields) };
    };
    let first = await lookup();
    assert.true(first.built);
    assert.true(first.fields.includes('nickname'));
    assert.deepEqual(await lookup(), { ...first, built: false });

    onFetch = async (url) =>
      url === `${clinic}pet.gts`
        ? new Response(
            `
            import { contains, field, CardDef } from "@cardstack/base/card-api";
            import StringField from "@cardstack/base/string";
            class Creature extends CardDef {
              @field petName = contains(StringField);
            }
            export class Pet extends Creature {}
          `,
            { headers: { 'content-type': 'application/vnd.card+source' } },
          )
        : undefined;
    let edited = await lookup();
    assert.true(edited.built);
    assert.true(edited.fields.includes('petName'), 'the edit is read');
  });

  test('a module that was not there is looked for again once the index has it', async function (assert) {
    let isWritten = false;
    onFetch = async (url) =>
      isWritten && url === `${clinic}late.gts`
        ? new Response(
            `import { CardDef } from "@cardstack/base/card-api";
             export class Late extends CardDef {}`,
            { headers: { 'content-type': 'application/vnd.card+source' } },
          )
        : undefined;
    let isIndexed = false;
    let lookup = async () => {
      fetched = [];
      let read = await nodeDefinitions
        .definitionsFor(clinicOwner, {
          expected: [],
          readIndexed: async () =>
            new Map(
              isIndexed
                ? [
                    [
                      `${clinic}late`,
                      [{ url: `${clinic}late.gts`, contentHash: null }],
                    ],
                  ]
                : [],
            ),
        })
        .lookup({ module: rri(`${clinic}late`), name: 'Late' });
      return 'error' in read ? read.error.status : 'found';
    };
    assert.strictEqual(await lookup(), 404);
    assert.true(fetched.length > 0, 'it is looked for');
    assert.strictEqual(await lookup(), 404);
    assert.deepEqual(fetched, [], 'and not again by the next batch');
    isWritten = isIndexed = true;
    assert.strictEqual(await lookup(), 'found');
  });

  test('nothing asks the index for a module once its visits have ended', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let asked = 0;
    let definitions = nodeDefinitions.definitionsFor(clinicOwner, {
      expected: [],
      readIndexed: async () => {
        asked++;
        return new Map();
      },
    });
    await definitions.lookupModule(rri(`${clinic}fees`));
    definitions.close();
    await assert.rejects(
      definitions.lookupModule(rri(`${clinic}bill`)) as Promise<unknown>,
      /asked for after its visits ended/,
    );
    assert.strictEqual(asked, 1);
  });

  test('reads of a parse whose thread fails share one more parse', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let parses = 0;
    let definitions = makeNodeDefinitions(VERSION, {
      // The first parse of fees.ts fails as one does when its pool thread
      // dies, after a second read has joined it.
      parseModule: async (moduleURL, source) => {
        if (moduleURL.endsWith('fees.ts') && parses++ === 0) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          throw new Error('the definition thread exited with code 1');
        }
        return await parseModuleIR(moduleURL, source);
      },
    });
    let lookupModule = definitions.definitionsFor(clinicOwner).lookupModule;
    let reads = await Promise.all([
      lookupModule(rri(`${clinic}fees.ts`)),
      lookupModule(rri(`${clinic}fees.ts`)),
    ]);
    assert.ok(
      reads.every((read) => (read as ModuleSource).ir.exports),
      'both reads get the IR',
    );
    assert.strictEqual(parses, 2, 'from one more parse');
  });

  test('a parse that fails twice is not tried again for a while', async function (assert) {
    onFetch = async (url) => serveBill(url);
    let parses = 0;
    let definitions = makeNodeDefinitions(VERSION, {
      parseModule: async (moduleURL, source) => {
        if (moduleURL.endsWith('fees.ts')) {
          parses++;
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error(
            `parsing ${moduleURL} ran out of its definition thread's 2048 MB heap limit`,
          );
        }
        return await parseModuleIR(moduleURL, source);
      },
    });
    let lookupModule = definitions.definitionsFor(clinicOwner).lookupModule;
    let reads = await Promise.allSettled(
      Array.from({ length: 10 }, () => lookupModule(rri(`${clinic}fees.ts`))),
    );
    assert.true(
      reads.every(({ status }) => status === 'rejected'),
      'every read fails',
    );
    assert.strictEqual(parses, 2, 'after one parse and one more');
    await assert.rejects(
      lookupModule(rri(`${clinic}fees.ts`)) as Promise<unknown>,
      /ran out of its definition thread's 2048 MB heap limit/,
      'a later read fails with the same error',
    );
    assert.strictEqual(parses, 2, 'without parsing again');
  });

  test('a resolve on a thread does not wait for a parse queued behind it', async function (assert) {
    let pool = new NodeDefinitionPool({ threads: 1, timeLimitMs: 10_000 });
    let definitions = makeNodeDefinitions(VERSION, pool);
    let feesReads = 0;
    let queuedRead: Promise<unknown> | undefined;
    onFetch = async (url) => {
      if (url === `${clinic}fees.ts` && feesReads++ === 0) {
        // The resolve of bill.gts, holding the only thread, has asked for
        // fees.ts. Before it is answered, an index visit reads fees.ts too,
        // and its parse waits in the queue for that thread.
        queuedRead = definitions
          .definitionsFor(clinicOwner)
          .lookupModule(rri(`${clinic}fees.ts`));
        let deadline = Date.now() + 5_000;
        while (pool.stats().queued === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      return serveBill(url);
    };
    try {
      let built = await definitions.build([`${clinic}bill.gts`]);
      assert.strictEqual(feesReads, 2, 'both read fees.ts');
      assert.strictEqual(
        built.modules[0],
        `${clinic}bill.gts`,
        'bill.gts is built',
      );
      assert.strictEqual(built.errors, 0, 'with no error');
      assert.strictEqual(built.failed, 0, 'and nothing left unbuilt');
      assert.ok(
        ((await queuedRead) as ModuleSource).ir.exports,
        'the queued parse completes too',
      );
      assert.strictEqual(
        pool.takeStats().threadFailures,
        0,
        'and no thread was stopped for running past its limit',
      );
    } finally {
      await pool.close();
    }
  });

  test('a module named without its extension is the file the realm resolves it to, whatever the index has', async function (assert) {
    // The index has `address.gts`, which is still there.
    let source = `export const planet = 'Mars';`;
    onFetch = async (url) =>
      url === `${clinic}address.js`
        ? new Response(source, {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : undefined;
    let found = await nodeDefinitions
      .definitionsFor(clinicOwner)
      .lookupModule(rri(`${clinic}address`));
    assert.strictEqual(
      typeof found === 'string' ? found : found.source,
      source,
    );
  });

  test('a module that does not exist stores nothing', async function (assert) {
    let built = await nodeDefinitions.build([`${clinic}nowhere.gts`]);
    assert.deepEqual(built, { modules: [], errors: 0, failed: 0 });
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

  test('an index visit finds only the definitions its user may read', async function (assert) {
    let source = `
      import { contains, field, CardDef, FieldDef } from "@cardstack/base/card-api";
      class Code extends FieldDef {}
      class Kept extends CardDef {}
      export class Secret extends Kept {
        @field code = contains(Code);
      }
    `;
    onFetch = async (url) =>
      url === `${vault}secret.gts`
        ? new Response(source, {
            headers: { 'content-type': 'application/vnd.card+source' },
          })
        : url.startsWith(vault)
          ? new Response('', { status: 404 })
          : undefined;
    let secret = { module: rri(`${vault}secret`), name: 'Secret' };
    let refs: CodeRef[] = [
      secret,
      { type: 'fieldOf', card: secret, field: 'code' },
      { type: 'ancestorOf', card: secret },
    ];
    // The owner's visit leaves an entry that a later lookup could find.
    for (let user of [clinicOwner, '@reader:localhost']) {
      let { lookup } = nodeDefinitions.definitionsFor(user);
      for (let ref of refs) {
        let read = await lookup(ref);
        assert.true('definition' in read, `${user}: ${JSON.stringify(read)}`);
      }
    }
    let { lookup } = nodeDefinitions.definitionsFor('@stranger:localhost');
    for (let ref of refs) {
      let read = await lookup(ref);
      let label = 'type' in ref ? ref.type : 'an export';
      let status = 'error' in read ? read.error.status : 'found';
      assert.strictEqual(status, 404, label);
    }
    let unparsable = await nodeDefinitions.definitionsFor(clinicOwner).lookup({
      type: 'ancestorOf',
      card: { module: rri(`${clinic}unparsable`), name: 'Unparsable' },
    });
    assert.strictEqual(
      'error' in unparsable ? unparsable.error.status : 'found',
      406,
      'a module that does not parse',
    );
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
      { modules: [`${clinic}patient.gts`], errors: 0, failed: 1 },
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
    assert.deepEqual(built, {
      modules: [`${clinic}outside.gts`],
      errors: 0,
      failed: 0,
    });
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
    assert.deepEqual(built, {
      modules: [`${clinic}unserved.gts`],
      errors: 0,
      failed: 0,
    });
    let unserved = await nodeRow(`${clinic}unserved.gts`);
    assert.strictEqual(unserved?.error_doc, null);
    assert.deepEqual(unserved?.deps, []);
  });

  test('a type in a realm on another server is one Node can’t compute, not one that is missing', async function (assert) {
    let { lookup } = nodeDefinitions.definitionsFor(clinicOwner);
    let elsewhere = await lookup({
      module: rri('https://elsewhere.example/clinic/patient'),
      name: 'Patient',
    });
    assert.deepEqual(elsewhere, {
      built: false,
      unsupported: 'non-realm-definition',
    });
    let here = await lookup({
      module: rri(new URL('/no-such-realm/patient', clinic).href),
      name: 'Patient',
    });
    assert.strictEqual('error' in here ? here.error.status : 'found', 404);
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
      modules: [],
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

  module('in a shadow_index job', function (hooks) {
    type ModuleArgs = Parameters<Prerenderer['prerenderModule']>[0];
    type ModuleResponse = Awaited<ReturnType<Prerenderer['prerenderModule']>>;
    // The modules a shadow worker asks a tab for.
    let rendered: ModuleArgs[];
    // Changes what the tab answers for a module.
    let onRendered:
      | ((
          url: string,
          response: ModuleResponse,
        ) => ModuleResponse | Promise<ModuleResponse>)
      | undefined;

    // Answers a shadow worker's read of a module when it returns a response.
    let shadowFetch: typeof onFetch;

    hooks.beforeEach(function () {
      rendered = [];
      onRendered = undefined;
      shadowFetch = undefined;
    });

    // Renders the modules of the test's own realms. A definition reaches
    // dozens of the base realm's, which no test here looks at.
    async function makePrerenderer(): Promise<Prerenderer> {
      let tabs = await getTestPrerenderer();
      return {
        ...tabs,
        async prerenderModule(args) {
          if (![clinic, zoo, vault].some((url) => args.url.startsWith(url))) {
            throw new Error(`not rendered in this test: ${args.url}`);
          }
          rendered.push(args);
          let response = await tabs.prerenderModule(args);
          return (await onRendered?.(args.url, response)) ?? response;
        },
      };
    }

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
        prerenderer: await makePrerenderer(),
        createPrerenderAuth: testCreatePrerenderAuth,
        shadowIndexOnly: true,
        createNodeDefinitions: withDefinitions
          ? ({ getAuthedFetch }) =>
              new NodeDefinitions({
                dbAdapter,
                virtualNetwork,
                matrixServerName: 'localhost',
                async getAuthedFetch(args) {
                  let authedFetch = await getAuthedFetch(args);
                  return (async (input: URL, init?: RequestInit) =>
                    (await shadowFetch?.(input.href)) ??
                    (await authedFetch(
                      input,
                      init,
                    ))) as typeof globalThis.fetch;
                },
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
      url: string | string[] = `${clinic}person.gts`,
    ) {
      await withShadowWorker(withDefinitions, async () => {
        await publisher.publish<unknown>({
          jobType: 'shadow_index',
          concurrencyGroup: shadowIndexConcurrencyGroup(realmURL),
          priority: shadowIndexPriority,
          timeout: SHADOW_INDEX_JOB_TIMEOUT_SEC,
          args: {
            realmURL,
            urls: Array.isArray(url) ? url : [url],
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
      assert.deepEqual(await verdicts(clinic), []);
    });

    interface VerdictRow {
      module_url: string;
      name: string;
      verdict: string;
      reasons: string[];
      differences: { path: string; code: string }[];
      translation: { status: string; reasons?: { code: string }[] } | null;
      indexer_version: string;
      node_built_at: string;
      job_id: number;
      source_hash: string | null;
      definition_hash: string | null;
      builder_changed_version: string | null;
      platform_hash: string | null;
      confirmed_versions: string[];
    }

    async function verdicts(realmURL: string): Promise<VerdictRow[]> {
      return (await dbAdapter.execute(
        `SELECT * FROM shadow_definitions WHERE realm_url = $1 ORDER BY module_url, name`,
        { bind: [realmURL] },
      )) as unknown as VerdictRow[];
    }

    async function ageVerdicts(minutes: number) {
      await dbAdapter.execute(
        `UPDATE shadow_definitions SET checked_at = checked_at - $1::bigint`,
        { bind: [minutes * 60 * 1000] },
      );
    }

    async function tabRow(url: string) {
      return (await rows('tab')).find((row) => row.url === url);
    }

    async function deleteTabRow(url: string) {
      await dbAdapter.execute(
        `DELETE FROM modules WHERE builder = 'tab' AND url = $1`,
        { bind: [url] },
      );
    }

    // Leaves a tab entry as one built from other source would be.
    async function makeTabRowDiffer(url: string) {
      let tab = await tabRow(url);
      let changed = structuredClone(tab!.definitions);
      for (let definition of Object.values(changed)) {
        if (definition.type === 'definition') {
          definition.definition.displayName = 'Before the edit';
        }
      }
      await dbAdapter.execute(
        `UPDATE modules SET definitions = $1::jsonb WHERE builder = 'tab' AND url = $2`,
        { bind: [JSON.stringify(changed), url] },
      );
    }

    // Puts every error entry past its lifetime.
    async function expireErrors() {
      await dbAdapter.execute(
        `UPDATE modules SET created_at = created_at::bigint - 3600000
         WHERE error_doc IS NOT NULL`,
      );
    }

    function failToEvaluate(
      url: string,
      response: ModuleResponse,
    ): ModuleResponse {
      return {
        ...response,
        status: 'error',
        definitions: {},
        error: {
          type: 'module-error',
          error: {
            message: `could not evaluate ${url}`,
            status: 500,
            additionalErrors: null,
          },
        },
      };
    }

    // Takes the `searchable` annotation off a definition's fields.
    function withoutSearchable<
      T extends { definitions: ModuleRow['definitions'] },
    >(entry: T): T {
      let changed = structuredClone(entry);
      for (let definition of Object.values(changed.definitions)) {
        if (definition.type === 'definition') {
          for (let field of Object.values(definition.definition.fieldDefs)) {
            delete field.searchable;
          }
        }
      }
      return changed;
    }

    // Whether a definition is trusted, as a Node builder of `version` reads or
    // builds the module's entry now.
    async function trust(url: string, name: string, version = VERSION) {
      let node = await makeNodeDefinitions(version).entryOf(url);
      return (await definitionTrust(dbAdapter, node!, version)).get(name);
    }

    async function edit(path: string, source: string) {
      await realm.write(path, source);
      await realm.indexing();
      await realm.incrementalIndexing();
    }

    function visitSource(displayName: string) {
      return `
        import { contains, field, linksTo, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { Person } from "./person";
        export class Visit extends CardDef {
          static displayName = "${displayName}";
          @field reason = contains(StringField);
          @field person = linksTo(Person, { searchable: true });
        }
      `;
    }

    // Changes each definition of the Node entry that `version` built.
    async function changeNodeEntry(
      url: string,
      version: string,
      change: (definition: ModuleDefinitionResult) => void,
    ) {
      let row = (await rows('node')).find(
        (row) => row.url === url && row.indexer_version === version,
      );
      let changed = structuredClone(row!.definitions);
      for (let definition of Object.values(changed)) {
        if (definition.type === 'definition') {
          change(definition);
        }
      }
      await dbAdapter.execute(
        `UPDATE modules SET definitions = $1::jsonb
         WHERE builder = 'node' AND url = $2 AND indexer_version = $3`,
        { bind: [JSON.stringify(changed), url, version] },
      );
    }

    test('a definition both builders agree on is a match, and so is one of another realm it reaches', async function (assert) {
      // Emits an event, so the channel's logger is there to listen to.
      await runShadowJob(false);
      let info = sinon.stub(logger(NODE_INDEX_CHANNEL), 'info');
      let tab = await tabRow(`${clinic}patient.gts`);
      assert.ok(tab, 'indexing the realm built a tab entry');

      await runShadowJob(true, clinic, `${clinic}patient.gts`);

      let [patient, ...others] = await verdicts(clinic);
      assert.deepEqual(others, [], 'only the module the job was given');
      assert.strictEqual(patient.module_url, `${clinic}patient`);
      assert.strictEqual(patient.name, 'Patient');
      assert.strictEqual(patient.verdict, 'match');
      assert.deepEqual(patient.reasons, []);
      assert.deepEqual(patient.differences, []);
      assert.deepEqual(patient.translation, { status: 'authored' });
      assert.strictEqual(patient.indexer_version, VERSION);
      let node = await nodeRow(`${clinic}patient.gts`);
      assert.strictEqual(
        patient.node_built_at,
        node?.created_at,
        'it names the Node entry it is about',
      );
      let { sourceHash, definitionHash } = definitionIn(node, 'Patient')!;
      assert.ok(sourceHash, 'the Node entry has a source hash');
      assert.ok(definitionHash, 'and a definition hash');
      assert.deepEqual(
        [patient.source_hash, patient.definition_hash],
        [sourceHash, definitionHash],
        'it records what it was checked against',
      );
      let chain = [
        `${clinic}patient/Patient`,
        `${zoo}animal/Animal`,
        baseCardKey,
      ];
      assert.deepEqual(
        [
          definitionIn(node, 'Patient')?.types,
          definitionIn(tab, 'Patient')?.types,
        ],
        [chain, chain],
        'both record the same adoption chain, its ancestor in another realm included',
      );
      assert.deepEqual(
        (await verdicts(zoo)).map(({ name, verdict }) => ({ name, verdict })),
        [{ name: 'Animal', verdict: 'match' }],
      );
      assert.deepEqual(
        rendered.map(({ url, renderOptions, separateTab }) => ({
          url,
          clearCache: renderOptions?.clearCache,
          separateTab,
        })),
        [{ url: `${clinic}patient.gts`, clearCache: true, separateTab: true }],
        'the tab entries in place are used, except that a match on a module that reaches another realm counts once a tab builds it from the current modules',
      );

      let events = info.args.map(([line]) => JSON.parse(line));
      let event = events.find(({ name }) => name === 'Patient');
      assert.deepEqual(event, {
        channel: NODE_INDEX_CHANNEL,
        event: 'definition-verdict',
        realmURL: clinic,
        jobId: patient.job_id,
        module: `${clinic}patient`,
        name: 'Patient',
        verdict: 'match',
        reasons: [],
        translation: 'authored',
        differences: [],
        differenceCount: 0,
        indexerVersion: VERSION,
      });
      let job = events.find(({ event }) => event === 'shadow-job');
      assert.strictEqual(job.definitionMatches, 2);
      assert.strictEqual(job.definitionMismatches, 0);
      assert.strictEqual(job.definitionRejections, 0);
    });

    // Changes the adoption chain the tab records beside each definition.
    function withTypes(change: (types: string[]) => string[]) {
      return (_url: string, response: ModuleResponse): ModuleResponse => {
        let changed = structuredClone(response);
        for (let definition of Object.values(changed.definitions)) {
          if (definition.type === 'definition') {
            definition.types = change(definition.types);
          }
        }
        return changed;
      };
    }

    test('an adoption chain with a type missing, or in another order, is a mismatch at each entry that differs', async function (assert) {
      let changes: Record<string, (types: string[]) => string[]> = {
        // [Patient, Animal, CardDef]
        [`${clinic}patient.gts`]: ([self, , root]) => [self, root],
        // [Pet, its unexported ancestor, CardDef]
        [`${clinic}pet.gts`]: ([self, parent, root]) => [self, root, parent],
      };
      onRendered = (url, response) =>
        changes[url] ? withTypes(changes[url])(url, response) : response;
      await deleteTabRow(`${clinic}patient.gts`);
      await deleteTabRow(`${clinic}pet.gts`);
      await runShadowJob(true, clinic, Object.keys(changes));

      let [patient, pet] = await verdicts(clinic);
      for (let verdict of [patient, pet]) {
        assert.strictEqual(verdict.verdict, 'mismatch', verdict.name);
        assert.deepEqual(verdict.reasons, ['types'], verdict.name);
        assert.deepEqual(
          verdict.differences,
          [
            { path: 'types[1]', code: 'types' },
            { path: 'types[2]', code: 'types' },
          ],
          verdict.name,
        );
      }
      assert.false(
        (await trust(`${clinic}patient.gts`, 'Patient'))?.trusted,
        'a chain that differs takes the trust away',
      );
    });

    test('an ancestor its module does not export is in the chain both builders record', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}pet.gts`);

      let [pet] = await verdicts(clinic);
      assert.strictEqual(pet.name, 'Pet');
      assert.deepEqual(pet.differences, []);
      assert.strictEqual(pet.verdict, 'match');
      let types = [
        `${clinic}pet/Pet`,
        `${clinic}pet/Pet/ancestor`,
        baseCardKey,
      ];
      assert.deepEqual(
        definitionIn(await nodeRow(`${clinic}pet.gts`), 'Pet')?.types,
        types,
      );
      assert.deepEqual(
        definitionIn(await tabRow(`${clinic}pet.gts`), 'Pet')?.types,
        types,
      );
    });

    test('a `searchable` that differs is a mismatch until the tab agrees', async function (assert) {
      onRendered = (_url, response) => withoutSearchable(response);
      await deleteTabRow(`${clinic}visit.gts`);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);

      let [visit] = await verdicts(clinic);
      assert.strictEqual(visit.name, 'Visit');
      assert.strictEqual(visit.verdict, 'mismatch');
      assert.deepEqual(visit.reasons, ['searchable']);
      // `cardInfo` and other inherited fields may be annotated too.
      assert.true(
        visit.differences.some(
          ({ path, code }) =>
            path === 'fields.person.searchable' && code === 'searchable',
        ),
        JSON.stringify(visit.differences),
      );
      assert.deepEqual(visit.translation, { status: 'authored' });
      assert.strictEqual(
        visit.node_built_at,
        (await nodeRow(`${clinic}visit.gts`))?.created_at,
        'it names the Node entry it is about',
      );

      onRendered = undefined;
      let count = rendered.length;
      await ageVerdicts(9);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.strictEqual(
        rendered.length,
        count,
        'a job soon after passes over the module',
      );
      assert.strictEqual((await verdicts(clinic))[0].verdict, 'mismatch');

      await ageVerdicts(2);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.strictEqual(
        (await verdicts(clinic))[0].verdict,
        'match',
        'a job after ten minutes checks it again, though neither the module nor Node’s definition changed',
      );
      assert.deepEqual(await trust(`${clinic}visit.gts`, 'Visit'), {
        trusted: true,
        due: false,
      });
    });

    test('a definition that no longer matches after an edit loses its trust', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.deepEqual(await trust(`${clinic}visit.gts`, 'Visit'), {
        trusted: true,
        due: false,
      });

      let editedAt = Date.now();
      await edit('visit.gts', visitSource('Appointment'));
      assert.deepEqual(
        await trust(`${clinic}visit.gts`, 'Visit'),
        { trusted: true, due: true },
        'it stays trusted until the shadow checks the edit',
      );

      await deleteTabRow(`${clinic}visit.gts`);
      onRendered = (_url, response) => withoutSearchable(response);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.strictEqual((await verdicts(clinic))[0].verdict, 'mismatch');
      let { sourcesChangedAt, ...rest } = (await trust(
        `${clinic}visit.gts`,
        'Visit',
      )) as { sourcesChangedAt?: number };
      assert.deepEqual(rest as any, { trusted: false, reason: 'mismatch' });
      assert.true(
        sourcesChangedAt! >= editedAt,
        'it says when the sources it was trusted through changed',
      );
    });

    test('a rebuild that fails leaves readers the tab entry they had', async function (assert) {
      await makeTabRowDiffer(`${clinic}visit.gts`);
      let before = await tabRow(`${clinic}visit.gts`);
      onRendered = failToEvaluate;
      await runShadowJob(true, clinic, `${clinic}visit.gts`);

      assert.strictEqual(rendered.length, 1, 'the tab was asked');
      assert.deepEqual(await tabRow(`${clinic}visit.gts`), before);
      assert.deepEqual(await verdicts(clinic), []);
    });

    test('an edit to another realm while the tab builds leaves no verdict', async function (assert) {
      await makeTabRowDiffer(`${clinic}patient.gts`);
      onRendered = (_url, response) => {
        shadowFetch = async (url) =>
          url === `${zoo}animal.gts`
            ? new Response(
                `
                  import { contains, field, CardDef } from "@cardstack/base/card-api";
                  import StringField from "@cardstack/base/string";
                  export class Animal extends CardDef {
                    @field diet = contains(StringField);
                  }
                `,
                { headers: { 'content-type': 'application/vnd.card+source' } },
              )
            : undefined;
        return response;
      };
      await runShadowJob(true, clinic, `${clinic}patient.gts`);

      assert.deepEqual(await verdicts(clinic), []);
      assert.true(
        Object.keys(
          definitionIn(await nodeRow(`${clinic}patient.gts`), 'Patient')!
            .definition.fields,
        ).includes('diet'),
        'the Node entry has the edit',
      );
    });

    test('a build that fails leaves readers the entry one of them stored meanwhile', async function (assert) {
      let stored = await tabRow(`${clinic}visit.gts`);
      await deleteTabRow(`${clinic}visit.gts`);
      onRendered = async (url, response) => {
        // As a reader in another process stores it.
        await dbAdapter.execute(
          `INSERT INTO modules
            (url, cache_scope, auth_user_id, resolved_realm_url, definitions, deps,
             diagnostics, created_at, file_alias, builder, indexer_version)
           SELECT
             url, cache_scope, auth_user_id, resolved_realm_url, definitions, deps,
             diagnostics, created_at, file_alias, builder, indexer_version
           FROM jsonb_populate_record(NULL::modules, $1::jsonb)`,
          { bind: [JSON.stringify(stored)] },
        );
        return failToEvaluate(url, response);
      };
      await runShadowJob(true, clinic, `${clinic}visit.gts`);

      assert.strictEqual(rendered.length, 1, 'the tab was asked');
      assert.deepEqual(await tabRow(`${clinic}visit.gts`), stored);
      assert.strictEqual(
        (await verdicts(clinic))[0].verdict,
        'match',
        'the check uses it too',
      );
    });

    test('a tab drops the modules it holds only for a module that reaches another realm', async function (assert) {
      for (let name of ['patient', 'visit']) {
        await makeTabRowDiffer(`${clinic}${name}.gts`);
      }
      onRendered = (_url, response) => {
        let changed = structuredClone(response);
        for (let definition of Object.values(changed.definitions)) {
          if (definition.type === 'definition') {
            definition.definition.displayName = 'Different';
          }
        }
        return changed;
      };
      await runShadowJob(true, clinic, `${clinic}patient.gts`);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.deepEqual(
        rendered.map(({ url, renderOptions, separateTab }) => ({
          url,
          clearCache: renderOptions?.clearCache,
          separateTab,
        })),
        [
          {
            url: `${clinic}patient.gts`,
            clearCache: undefined,
            separateTab: undefined,
          },
          { url: `${clinic}patient.gts`, clearCache: true, separateTab: true },
          {
            url: `${clinic}visit.gts`,
            clearCache: undefined,
            separateTab: undefined,
          },
        ],
        'and only in a tab of its own',
      );
    });

    test('a build that fails on the modules a tab holds is tried again without them', async function (assert) {
      await makeTabRowDiffer(`${clinic}patient.gts`);
      onRendered = (url, response) =>
        rendered.at(-1)?.renderOptions?.clearCache
          ? response
          : failToEvaluate(url, response);
      await runShadowJob(true, clinic, `${clinic}patient.gts`);

      assert.deepEqual(
        rendered.map(({ renderOptions }) => renderOptions?.clearCache),
        [undefined, true],
      );
      assert.strictEqual((await verdicts(clinic))[0]?.verdict, 'match');
    });

    test('a module the Node builder still cannot build is not rendered again', async function (assert) {
      shadowFetch = async (url) =>
        url === `${clinic}visit.gts`
          ? new Response('export class {', {
              headers: { 'content-type': 'application/vnd.card+source' },
            })
          : undefined;
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      let [first] = await verdicts(clinic);
      assert.deepEqual(first.reasons, ['node-error']);
      assert.strictEqual(rendered.length, 1, 'a tab confirms it once');

      await expireErrors();
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      let [second] = await verdicts(clinic);
      assert.deepEqual(second.reasons, ['node-error']);
      assert.true(
        Number(second.node_built_at) > Number(first.node_built_at),
        'the Node builder tried again',
      );
      assert.strictEqual(rendered.length, 1);
    });

    test('a definition in a module too large for Node to read is rejected, not a mismatch', async function (assert) {
      shadowFetch = async (url) =>
        url === `${clinic}visit.gts`
          ? new Response('f(1);'.repeat(150_000), {
              headers: { 'content-type': 'application/vnd.card+source' },
            })
          : undefined;
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      let [first] = await verdicts(clinic);
      assert.strictEqual(first.verdict, 'rejected');
      assert.deepEqual(first.reasons, ['module-past-limit']);
      assert.strictEqual(rendered.length, 1, 'a tab confirms it once');

      await expireErrors();
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.strictEqual(rendered.length, 1);
    });

    test('a module neither side can build is not rendered again', async function (assert) {
      await deleteTabRow(`${clinic}unparsable.gts`);
      await runShadowJob(true, clinic, `${clinic}unparsable.gts`);
      assert.strictEqual(rendered.length, 1);
      assert.ok((await tabRow(`${clinic}unparsable.gts`))?.error_doc);

      await expireErrors();
      await runShadowJob(true, clinic, `${clinic}unparsable.gts`);
      assert.strictEqual(rendered.length, 1);
      assert.deepEqual(await verdicts(clinic), []);
    });

    test('a tab entry that is out of date is built again before it counts as a mismatch', async function (assert) {
      await makeTabRowDiffer(`${clinic}visit.gts`);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);

      assert.deepEqual(
        rendered.map(({ url }) => url),
        [`${clinic}visit.gts`],
      );
      let [visit] = await verdicts(clinic);
      assert.strictEqual(visit.verdict, 'match');
    });

    test('a definition whose translation is rejected says why', async function (assert) {
      onRendered = withTypes(([self]) => [self]);
      await deleteTabRow(`${clinic}clock.gts`);
      await runShadowJob(true, clinic, `${clinic}clock.gts`);

      let [clock] = await verdicts(clinic);
      assert.strictEqual(clock.name, 'Clock');
      assert.strictEqual(clock.verdict, 'rejected');
      assert.deepEqual(clock.reasons, ['reads-clock']);
      assert.deepEqual(
        clock.differences,
        [{ path: 'types[1]', code: 'types' }],
        'what the Node builder does make of it is compared, its chain included',
      );
      assert.strictEqual(clock.translation?.status, 'rejected');
      assert.deepEqual(
        clock.translation?.reasons?.map(({ code }) => code),
        ['reads-clock'],
      );
    });

    test('a field declared with a `field` a realm module re-exports rejects its definition, rather than going missing', async function (assert) {
      await edit(
        'card-api-helpers.gts',
        `export { field, contains } from "@cardstack/base/card-api";`,
      );
      await edit(
        'badge.gts',
        `
          import { CardDef } from "@cardstack/base/card-api";
          import { field, contains } from "./card-api-helpers";
          import StringField from "@cardstack/base/string";
          export class Badge extends CardDef {
            static displayName = "Badge";
            @field label = contains(StringField);
          }
        `,
      );
      await runShadowJob(true, clinic, `${clinic}badge.gts`);

      let badge = (await verdicts(clinic)).find((v) => v.name === 'Badge');
      assert.strictEqual(badge?.verdict, 'rejected');
      assert.deepEqual(badge?.reasons, ['platform-name-not-imported']);
      assert.deepEqual(
        badge?.differences,
        [{ path: 'fields.label', code: 'missing-field' }],
        'the tab has the field, which the Node builder could not read',
      );
    });

    test('a module stored as compiled output rejects its definition, rather than losing its fields', async function (assert) {
      await edit(
        'compiled.gts',
        `
          import { CardDef, field, contains } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class Compiled extends CardDef {
            static displayName = "Compiled";
            static {
              dt7948.g(this.prototype, "label", [field], function () {
                return contains(StringField);
              });
            }
            #label = (dt7948.i(this, "label"), void 0);
          }
        `,
      );
      await runShadowJob(true, clinic, `${clinic}compiled.gts`);

      let compiled = (await verdicts(clinic)).find(
        (v) => v.name === 'Compiled',
      );
      assert.strictEqual(compiled?.verdict, 'rejected');
      assert.deepEqual(compiled?.reasons, ['compiled-decorator']);
      assert.deepEqual(
        compiled?.differences,
        [{ path: 'fields.label', code: 'missing-field' }],
        'the tab has the field, which the Node builder could not read',
      );
    });

    test('an exported enumField without markDefinition, and a card that uses it, match', async function (assert) {
      await edit(
        'ticket.gts',
        `
          import { CardDef, field, contains } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import enumField from "@cardstack/base/enum";
          export const Priority = enumField(StringField, {
            displayName: "Priority",
            options: ["low", "high"],
          });
          export class Ticket extends CardDef {
            static displayName = "Ticket";
            @field priority = contains(Priority);
          }
        `,
      );
      await runShadowJob(true, clinic, `${clinic}ticket.gts`);

      let found = await verdicts(clinic);
      for (let name of ['Priority', 'Ticket']) {
        let verdict = found.find((v) => v.name === name);
        assert.strictEqual(verdict?.verdict, 'match', `${name} matches`);
        assert.deepEqual(
          verdict?.differences,
          [],
          `${name} has no differences`,
        );
      }
    });

    test('an export a factory builds rejects its definition, rather than going missing', async function (assert) {
      await edit(
        'status-field.gts',
        `
          import { FieldDef } from "@cardstack/base/card-api";
          export function statusField(options: string[]) {
            return class Status extends FieldDef {
              static displayName = "Status";
              static options = options;
            };
          }
        `,
      );
      await edit(
        'job.gts',
        `
          import { statusField } from "./status-field";
          export const JobStatus = statusField(["open", "done"]);
        `,
      );
      await runShadowJob(true, clinic, `${clinic}job.gts`);

      let job = (await verdicts(clinic)).find((v) => v.name === 'JobStatus');
      assert.strictEqual(job?.verdict, 'rejected');
      assert.deepEqual(job?.reasons, ['class-factory']);
      assert.deepEqual(
        job?.differences,
        [{ code: 'code-ref', path: 'codeRef' }],
        'the tab builds it too, but has no export name for it without markDefinition',
      );
    });

    test('an icon its module does not export is no icon, as it is in a tab, and the definition matches', async function (assert) {
      await edit(
        'caption.gts',
        `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import { CaptionsIcon } from "@cardstack/boxel-icons/captions";
          export class Caption extends CardDef {
            static displayName = "Caption";
            static icon = CaptionsIcon;
            @field text = contains(StringField);
          }
        `,
      );
      await runShadowJob(true, clinic, `${clinic}caption.gts`);

      let caption = (await verdicts(clinic)).find((v) => v.name === 'Caption');
      assert.strictEqual(caption?.verdict, 'match');
      assert.deepEqual(caption?.differences, []);
    });

    test('an icon module that does not exist is the 404 icon, as it is in a tab, and the definition matches', async function (assert) {
      await edit(
        'lost-icon.gts',
        `
          import { contains, field, CardDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          import LostIcon from "@cardstack/boxel-icons/no-such-icon";
          export class LostIconCard extends CardDef {
            static displayName = "Lost Icon";
            static icon = LostIcon;
            @field text = contains(StringField);
          }
        `,
      );
      await runShadowJob(true, clinic, `${clinic}lost-icon.gts`);

      let lost = (await verdicts(clinic)).find(
        (v) => v.name === 'LostIconCard',
      );
      assert.strictEqual(lost?.verdict, 'match');
      assert.deepEqual(lost?.differences, []);
    });

    test('a tab entry that is missing is built at the shadow’s priority', async function (assert) {
      let before = await tabRow(`${clinic}person.gts`);
      await deleteTabRow(`${clinic}person.gts`);
      await runShadowJob(true);

      assert.deepEqual(
        rendered.map(({ url, realm, priority }) => ({ url, realm, priority })),
        [
          {
            url: `${clinic}person.gts`,
            realm: clinic,
            priority: shadowIndexPriority,
          },
        ],
      );
      let after = await tabRow(`${clinic}person.gts`);
      assert.deepEqual(
        after?.definitions,
        before?.definitions,
        'the entry is kept for its readers',
      );
      assert.strictEqual(after?.cache_scope, before?.cache_scope);
      assert.strictEqual(after?.auth_user_id, before?.auth_user_id);
      let [person] = await verdicts(clinic);
      assert.strictEqual(person.verdict, 'match');
    });

    test('a tab build that does not finish leaves no error for readers, and no verdict', async function (assert) {
      onRendered = (url, response) => ({
        ...response,
        status: 'error',
        definitions: {},
        error: {
          type: 'module-error',
          error: {
            message: `timed out rendering ${url}`,
            status: 504,
            renderTimeout: true,
            additionalErrors: null,
          },
        },
      });
      await deleteTabRow(`${clinic}person.gts`);
      await runShadowJob(true);

      assert.strictEqual(rendered.length, 1, 'the tab was asked');
      assert.notOk(await tabRow(`${clinic}person.gts`));
      assert.deepEqual(await verdicts(clinic), []);
    });

    test('a definition that only the Node builder can build is a mismatch', async function (assert) {
      onRendered = failToEvaluate;
      await deleteTabRow(`${clinic}person.gts`);
      await runShadowJob(true);

      let [person] = await verdicts(clinic);
      assert.strictEqual(person.verdict, 'mismatch');
      assert.deepEqual(person.differences, [
        { path: '', code: 'browser-error' },
      ]);
    });

    test('a definition or module that is gone loses its verdict', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      let names = async () => (await verdicts(clinic)).map(({ name }) => name);
      assert.deepEqual(await names(), ['Address', 'Visit']);

      await realm.write(
        'address.gts',
        `
          import { contains, field, FieldDef } from "@cardstack/base/card-api";
          import StringField from "@cardstack/base/string";
          export class PostalAddress extends FieldDef {
            @field city = contains(StringField);
          }
        `,
      );
      await realm.delete('visit.gts');
      await realm.indexing();
      await realm.incrementalIndexing();
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.deepEqual(await names(), ['PostalAddress']);
    });

    test('a definition is not trusted until it has matched', async function (assert) {
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: false,
        reason: 'never-checked',
      });
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: true,
        due: false,
      });

      await dbAdapter.execute(
        `UPDATE shadow_definitions SET source_hash = NULL, definition_hash = NULL`,
      );
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: false, reason: 'never-checked' },
        'a verdict recorded before verdicts had hashes',
      );

      await runShadowJob(true, clinic, `${clinic}address.gts`);
      await dbAdapter.execute(
        `UPDATE shadow_definitions SET operations_hash = NULL`,
      );
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: false, reason: 'never-checked' },
        'a verdict recorded before verdicts had the operations',
      );
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: true, due: false },
        'the next job checks it again, though nothing changed',
      );

      await runShadowJob(true, clinic, `${clinic}clock.gts`);
      assert.deepEqual(await trust(`${clinic}clock.gts`, 'Clock'), {
        trusted: false,
        reason: 'rejected',
      });
    });

    test('a definition stays trusted, and is not built in a tab again, after every entry is cleared', async function (assert) {
      await runShadowJob(true);
      let before = await verdicts(clinic);
      assert.deepEqual(
        before.map(({ name, verdict }) => ({ name, verdict })),
        [{ name: 'Person', verdict: 'match' }],
      );
      let renders = rendered.length;

      // As a realm server start and the post-deployment step leave it.
      await dbAdapter.execute(`DELETE FROM modules`);
      assert.deepEqual(await trust(`${clinic}person.gts`, 'Person'), {
        trusted: true,
        due: false,
      });

      await dbAdapter.execute(`DELETE FROM modules`);
      await runShadowJob(true);
      assert.strictEqual(rendered.length, renders, 'no tab build');
      assert.notOk(await tabRow(`${clinic}person.gts`), 'nor a tab entry');
      assert.ok(
        definitionIn(await nodeRow(`${clinic}person.gts`), 'Person'),
        'the Node entry was built again',
      );
      assert.deepEqual(await verdicts(clinic), before, 'the verdict stands');
    });

    test('a definition stays trusted after a full reindex, and under a new indexer_version that builds the same definition', async function (assert) {
      await runShadowJob(true);
      await realm.reindex();
      assert.notOk(
        await nodeRow(`${clinic}person.gts`),
        'the reindex dropped the Node entry',
      );
      assert.deepEqual(await trust(`${clinic}person.gts`, 'Person'), {
        trusted: true,
        due: false,
      });

      assert.deepEqual(await trust(`${clinic}person.gts`, 'Person', 'newer'), {
        trusted: true,
        due: false,
      });
      assert.ok(
        (await rows('node')).some(
          (row) =>
            row.url === `${clinic}person.gts` &&
            row.indexer_version === 'newer',
        ),
        'the new version built its own entry',
      );
    });

    test('a definition stays trusted, and due a check, after an edit to its module or to one it imports', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}visit.gts`);

      await edit(
        'person.gts',
        `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        export class Person extends CardDef {
          static displayName = "Person";
          @field firstName = contains(StringField);
        }
      `,
      );
      assert.deepEqual(await trust(`${clinic}visit.gts`, 'Visit'), {
        trusted: true,
        due: true,
      });

      await edit('visit.gts', visitSource('Appointment'));
      assert.deepEqual(await trust(`${clinic}visit.gts`, 'Visit'), {
        trusted: true,
        due: true,
      });

      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      assert.strictEqual((await verdicts(clinic))[0].verdict, 'match');
      assert.deepEqual(
        await trust(`${clinic}visit.gts`, 'Visit'),
        { trusted: true, due: false },
        'the check is current',
      );
    });

    test('an edit that changes the adoption chain takes the trust away until the new chain is checked', async function (assert) {
      let pet = (parent: string) => `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        class Creature extends CardDef {
          @field nickname = contains(StringField);
        }
        export class Pet extends ${parent} {
          static displayName = "Pet";
          @field nickname = contains(StringField);
        }
      `;
      await edit('pet.gts', pet('Creature'));
      await runShadowJob(true, clinic, `${clinic}pet.gts`);
      assert.deepEqual(await trust(`${clinic}pet.gts`, 'Pet'), {
        trusted: true,
        due: false,
      });

      await edit('pet.gts', pet('CardDef'));
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: false, reason: 'chain-changed' },
        'Pet no longer descends from Creature',
      );

      await edit('pet.gts', pet('Creature'));
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: true, due: false },
        'an edit that puts back the chain that was checked brings the trust back',
      );

      await edit('pet.gts', pet('CardDef'));
      await runShadowJob(true, clinic, `${clinic}pet.gts`);
      assert.strictEqual((await verdicts(clinic))[0].verdict, 'match');
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: true, due: false },
        'the new chain is checked',
      );
    });

    test('an edit that changes the operations takes the trust away until they are checked', async function (assert) {
      let pet = (flag: string, displayName = 'Pet') => `
        import { contains, field, CardDef } from "@cardstack/base/card-api";
        import StringField from "@cardstack/base/string";
        import { operation, type OperationDeclaration } from "@cardstack/base/operations";
        export class Pet extends CardDef {
          static displayName = "${displayName}";
          @field nickname = contains(StringField);
          @operation static rename = {
            base: 'transform',
            set: { nickname: 'Rex' },
            ${flag}
          } satisfies OperationDeclaration;
        }
      `;
      let nonGrantable = 'nonGrantable: true,';
      await edit('pet.gts', pet(''));
      await runShadowJob(true, clinic, `${clinic}pet.gts`);
      assert.deepEqual(await trust(`${clinic}pet.gts`, 'Pet'), {
        trusted: true,
        due: false,
      });

      await edit('pet.gts', pet(nonGrantable));
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: false, reason: 'operations-changed' },
        'no policy may grant the operation now',
      );

      await edit(
        'pet.gts',
        pet(nonGrantable).replace(
          'export class Pet extends CardDef',
          'class Creature extends CardDef {} export class Pet extends Creature',
        ),
      );
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: false, reason: 'chain-changed' },
        'an edit that changes the chain too is named for the chain',
      );

      await edit('pet.gts', pet('', 'Companion'));
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: true, due: true },
        'an edit that puts back the operations that were checked brings the trust back',
      );

      await edit('pet.gts', pet(nonGrantable));
      let info = sinon.stub(logger(NODE_INDEX_CHANNEL), 'info');
      // Address was never checked.
      await runShadowJob(true, clinic, [
        `${clinic}address.gts`,
        `${clinic}pet.gts`,
      ]);
      assert.deepEqual(
        info.args
          .map(([line]) => JSON.parse(line))
          .filter(({ event }) => event === 'definition-verdict')
          .map(({ name, verdict }) => [name, verdict]),
        [
          ['Pet', 'match'],
          ['Address', 'match'],
        ],
        'the module waiting for the check goes first',
      );
      assert.deepEqual(
        await trust(`${clinic}pet.gts`, 'Pet'),
        { trusted: true, due: false },
        'the new operations are checked',
      );
    });

    test('a module saved with a syntax error and then fixed keeps its verdicts', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      let before = await verdicts(clinic);
      assert.strictEqual(before[0].verdict, 'match');

      await edit(
        'address.gts',
        `import { FieldDef } from "@cardstack/base/card-api";
         export class Address extends FieldDef {`,
      );
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.ok(
        (await nodeRow(`${clinic}address.gts`))?.error_doc,
        'the Node builder cannot build it',
      );
      assert.ok(
        (await tabRow(`${clinic}address.gts`))?.error_doc,
        'nor can a tab',
      );
      assert.deepEqual(await verdicts(clinic), before, 'the verdicts stay');

      await edit('address.gts', addressSource);
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: true,
        due: false,
      });
    });

    test('an edit the Node builder cannot express takes the trust away at once', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      await edit(
        'address.gts',
        `
        import { contains, field, FieldDef } from "@cardstack/base/card-api";
        import NumberField from "@cardstack/base/number";
        export class Address extends FieldDef {
          @field city = contains(NumberField, {
            computeVia: function () { return Date.now(); },
          });
        }
      `,
      );
      assert.strictEqual(
        (await verdicts(clinic))[0].verdict,
        'match',
        'before the shadow checks it',
      );
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: false,
        reason: 'rejected',
      });
    });

    test('a definition a new indexer_version builds differently from the same sources is not trusted until it is checked, edits or not', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      await makeNodeDefinitions('newer').build([`${clinic}address.gts`]);
      // As a builder whose output changed would store it.
      await changeNodeEntry(`${clinic}address.gts`, 'newer', (definition) => {
        definition.definition.displayName = 'Changed';
        definition.definitionHash = 'changed';
      });
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address', 'newer'),
        { trusted: false, reason: 'builder-changed' },
      );
      assert.strictEqual(
        (await verdicts(clinic))[0].builder_changed_version,
        'newer',
        'it is recorded',
      );
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: true, due: false },
        'the version that was checked, as after a rollback, still trusts it',
      );

      await edit('address.gts', addressSource.replace('city', 'town'));
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address', 'newer'),
        { trusted: false, reason: 'builder-changed' },
        'an edit does not bring the trust back',
      );

      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: true, due: false },
        'a check does',
      );
      assert.strictEqual(
        (await verdicts(clinic))[0].builder_changed_version,
        null,
      );
    });

    test('a new indexer_version trusts an edited definition only once it has built the checked sources the same way', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      await edit('address.gts', addressSource.replace('city', 'town'));
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address', 'newer'),
        { trusted: false, reason: 'new-builder' },
        'an edit since the deploy could hide a builder change',
      );
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: true, due: true },
        'the version that was checked keeps trusting it',
      );

      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address', 'newer'),
        { trusted: true, due: false },
      );
      assert.deepEqual(
        (await verdicts(clinic))[0].confirmed_versions,
        ['newer'],
        'the verdict records the new version',
      );
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address'),
        { trusted: true, due: false },
        'and the version that was checked trusts it as checked',
      );
      await edit('address.gts', addressSource);
      assert.deepEqual(
        await trust(`${clinic}address.gts`, 'Address', 'newer'),
        { trusted: true, due: true },
        'so a later edit keeps the trust',
      );
    });

    test('a change to the base realm leaves a definition trusted, and due a check that a tab takes part in', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}address.gts`);
      // As a deploy that changes a base realm module the definition reaches
      // leaves it, when Node's definition stays the same.
      await dbAdapter.execute(
        `UPDATE shadow_definitions SET platform_hash = 'before the deploy'`,
      );
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: true,
        due: true,
      });

      await runShadowJob(true, clinic, `${clinic}address.gts`);
      assert.notStrictEqual(
        (await verdicts(clinic))[0].platform_hash,
        'before the deploy',
        'the module was checked again',
      );
      assert.deepEqual(await trust(`${clinic}address.gts`, 'Address'), {
        trusted: true,
        due: false,
      });
    });

    test('a job checks the modules due a check first, and counts those it passes over', async function (assert) {
      await runShadowJob(true, clinic, `${clinic}person.gts`);
      await runShadowJob(true, clinic, `${clinic}visit.gts`);
      await edit('visit.gts', visitSource('Appointment'));
      let info = sinon.stub(logger(NODE_INDEX_CHANNEL), 'info');

      // Address was never checked, Person is current and Visit is due.
      await runShadowJob(true, clinic, [
        `${clinic}address.gts`,
        `${clinic}person.gts`,
        `${clinic}visit.gts`,
      ]);
      let events = info.args.map(([line]) => JSON.parse(line));
      assert.deepEqual(
        events
          .filter(({ event }) => event === 'definition-verdict')
          .map(({ name }) => name),
        ['Visit', 'Address'],
      );
      assert.strictEqual(
        events.find(({ event }) => event === 'shadow-job').definitionsCurrent,
        1,
      );
    });
  });

  test('the definition hash covers what parity compares, whatever the order of keys', async function (assert) {
    let definition = {
      type: 'card-def',
      codeRef: { module: `${clinic}person`, name: 'Person' },
      displayName: 'Person',
      fields: { firstName: 'f1' },
      fieldDefs: {
        f1: {
          type: 'contains',
          isPrimitive: true,
          isComputed: false,
          fieldOrCard: { module: '@cardstack/base/string', name: 'default' },
          serializerName: undefined,
        },
      },
    } as unknown as Parameters<typeof definitionHash>[0];
    let types = [`${clinic}person/Person`];
    let hash = definitionHash(definition, types);
    let changed = (change: (d: typeof definition) => void) => {
      let copy = structuredClone(definition);
      change(copy);
      return definitionHash(copy, types);
    };

    assert.strictEqual(
      definitionHash(
        {
          fieldDefs: {
            f1: {
              serializerName: undefined,
              fieldOrCard: {
                name: 'default',
                module: '@cardstack/base/string',
              },
              isComputed: false,
              isPrimitive: true,
              type: 'contains',
            },
          },
          fields: { firstName: 'f1' },
          displayName: 'Person',
          codeRef: { name: 'Person', module: `${clinic}person` },
          type: 'card-def',
        } as unknown as typeof definition,
        types,
      ),
      hash,
      'key order and an undefined key do not count',
    );
    let operationsOf = (rename: object) =>
      operationsHash({
        ...definition,
        operations: { rename },
      } as unknown as typeof definition);
    assert.strictEqual(
      operationsOf({ base: 'transform', set: { a: 1, b: 2 } }),
      operationsOf({ set: { b: 2, a: 1 }, base: 'transform', on: undefined }),
      'nor do they in the hash of the operations alone',
    );
    assert.notStrictEqual(
      operationsOf({ base: 'transform' }),
      operationsOf({ base: 'transform', nonGrantable: true }),
      'which covers what each operation declares',
    );
    assert.strictEqual(
      changed((d) => {
        d.fields.firstName = 'f2';
        d.fieldDefs = { f2: d.fieldDefs.f1 };
      }),
      hash,
      'a field is compared by name, not by the id it is stored under',
    );
    assert.notStrictEqual(
      changed((d) => (d.displayName = 'Patron')),
      hash,
      'display name',
    );
    assert.notStrictEqual(
      changed((d) => (d.fieldDefs.f1.searchable = true)),
      hash,
      "a field's searchable",
    );
    assert.notStrictEqual(
      definitionHash(definition, [...types, `${clinic}base/Base`]),
      hash,
      'types',
    );
    assert.notStrictEqual(
      changed((d) => (d.fields.lastName = 'missing')),
      hash,
      'a field whose definition is missing',
    );

    // As a release that compares one more part of a definition, or of each
    // field's definition.
    for (let [codes, part] of [
      [DEFINITION_CODES, 'of a definition'],
      [FIELD_CODES, "of a field's definition"],
    ] as [Record<string, string>, string][]) {
      codes.icon = 'icon';
      try {
        assert.notStrictEqual(
          definitionHash(definition, types),
          hash,
          `comparing one more part ${part} gives the same definition a new hash`,
        );
      } finally {
        delete codes.icon;
      }
    }
  });
});
