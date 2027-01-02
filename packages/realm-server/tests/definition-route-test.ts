import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, readFileSync } from 'fs';
import { basename, join } from 'path';

import {
  baseRealm,
  CachingDefinitionLookup,
  insertPermissions,
  rri,
  type CodeRef,
  type DefinitionBuilder,
  type LooseCardResource,
} from '@cardstack/runtime-common';
import type { IndexVisitInput } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import type { LinkedCardReader } from '@cardstack/runtime-common/index-runner/linked-card-reader';
import { checkDefinitionParity } from '@cardstack/runtime-common/node-definitions/definition-parity';
import {
  DefinitionRoutes,
  type RouteCause,
  type RouteStep,
} from '@cardstack/runtime-common/node-definitions/definition-route';
import { NodeDefinitions } from '@cardstack/runtime-common/node-definitions/node-definitions';
import { NodeIndexVisitProducer } from '@cardstack/runtime-common/node-indexer/index-visit';
import type { PgAdapter } from '@cardstack/postgres';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { REPO_REALMS } from './helpers/definition-resolver.ts';
import { createVirtualNetwork, setupDB } from './helpers/index.ts';

const REALM = 'https://routes.test/realm/';
const VERSION = 'test-version';

const IMPORTS = `
  import { CardDef, FieldDef, StringField, field, contains, containsMany, linksTo, linksToMany } from "@cardstack/base/card-api";
  import { bxl, jq } from "@cardstack/bxl";
`;

// The definitions the others reach. Each test sets what is wrong with them.
const TARGETS = `${IMPORTS}
  export class TargetCard extends CardDef {
    static displayName = "Target";
    @field name = contains(StringField);
  }
  export class TargetField extends FieldDef {
    @field name = contains(StringField);
  }
`;

const FILES: Record<string, string> = {
  'target.gts': TARGETS,
  'reaches.gts': `${IMPORTS}
    import { TargetCard, TargetField } from "./target";
    export class ByAncestor extends TargetCard {
      static displayName = "By ancestor";
    }
    export class ByField extends CardDef {
      static displayName = "By field";
      @field held = contains(TargetField);
    }
    export class Holder extends FieldDef {
      @field items = containsMany(TargetField);
    }
    export class ByFieldOfField extends CardDef {
      static displayName = "By field of field";
      @field holder = contains(Holder);
    }
    export class ByFormula extends CardDef {
      static displayName = "By formula";
      @field owner = linksTo(TargetCard);
      @field ownerName = contains(StringField, {
        computeVia: bxl(jq\`.owner.name\`),
      });
    }
    export class ByRoute extends CardDef {
      static displayName = "By route";
      @field owner = linksTo(TargetCard, { searchable: true });
    }
    export class Unread extends CardDef {
      static displayName = "Unread";
      @field owner = linksTo(TargetCard);
    }
  `,
  'loop.gts': `${IMPORTS}
    import { Book } from "./book";
    export class Author extends CardDef {
      static displayName = "Author";
      @field name = contains(StringField);
      @field books = linksToMany(() => Book, { searchable: true });
    }
  `,
  'book.gts': `${IMPORTS}
    import { Author } from "./loop";
    export class Book extends CardDef {
      static displayName = "Book";
      @field author = linksTo(() => Author);
      @field byline = contains(StringField, {
        computeVia: bxl(jq\`.author.name\`),
      });
    }
  `,
  'whole.gts': `${IMPORTS}
    import { TargetCard } from "./target";
    export class Middle extends CardDef {
      static displayName = "Middle";
      @field name = contains(StringField);
      @field owner = linksTo(TargetCard);
    }
    export class ReadsWhole extends CardDef {
      static displayName = "Reads whole";
      @field middle = linksTo(Middle);
      @field text = contains(StringField, {
        computeVia: bxl(jq\`.middle | tostring\`),
      });
    }
    export class ReadsName extends CardDef {
      static displayName = "Reads name";
      @field middle = linksTo(Middle);
      @field text = contains(StringField, {
        computeVia: bxl(jq\`.middle.name\`),
      });
    }
  `,
  'returned.gts': `${IMPORTS}
    import { JsonField } from "@cardstack/base/json-field";
    import { TargetCard } from "./target";
    export class Mid extends CardDef {
      static displayName = "Mid";
      @field t = linksTo(TargetCard);
      @field tName = contains(StringField, { computeVia: bxl(jq\`.t.name\`) });
      @field cardTitle = contains(StringField, { computeVia: bxl(jq\`.t.name\`) });
    }
    class Base extends CardDef {
      @field m = linksTo(Mid);
      @field snap = contains(JsonField, { computeVia: bxl(jq\`.m\`) });
      @field built = contains(JsonField, { computeVia: bxl(jq\`{ inner: .m }\`) });
      @field again = contains(JsonField, { computeVia: bxl(jq\`.snap\`) });
      @field who = linksTo(CardDef, { computeVia: bxl(jq\`.m\`) });
    }
    export class Holds extends Base { static displayName = "Holds"; }
    export class PastValue extends Base {
      static displayName = "Past value";
      @field text = contains(StringField, { computeVia: bxl(jq\`.snap.tName\`) });
    }
    export class PastBuilt extends Base {
      static displayName = "Past built";
      @field text = contains(StringField, { computeVia: bxl(jq\`.built.inner.tName\`) });
    }
    export class PastTwo extends Base {
      static displayName = "Past two";
      @field text = contains(StringField, { computeVia: bxl(jq\`.again.tName\`) });
    }
    export class PastWhole extends Base {
      static displayName = "Past whole";
      @field text = contains(StringField, { computeVia: bxl(jq\`.snap | tostring\`) });
    }
    export class PastLink extends Base {
      static displayName = "Past link";
      @field text = contains(StringField, { computeVia: bxl(jq\`.who.cardTitle\`) });
    }
    export class PastRoute extends Base {
      static displayName = "Past route";
      @field shown = linksTo(CardDef, { searchable: true, computeVia: bxl(jq\`.m\`) });
    }
    export class Endless extends CardDef {
      static displayName = "Endless";
      @field next = linksTo(() => Endless);
      @field loop = contains(JsonField, { computeVia: bxl(jq\`.next.loop.deeper\`) });
      @field text = contains(StringField, { computeVia: bxl(jq\`.loop.name\`) });
    }
  `,
  'shaped.gts': `${IMPORTS}
    import { TargetCard } from "./target";
    export class Inner extends FieldDef { @field t = linksTo(TargetCard); }
    export class Outer extends FieldDef {
      @field t = linksTo(TargetCard);
      @field inner = contains(Inner);
    }
    export class Nested extends CardDef {
      static displayName = "Nested";
      @field o = contains(Outer);
      @field made = contains(Outer, {
        computeVia: bxl(jq\`{ inner: .o }\`, { as: Outer }),
      });
    }
    export class Same extends CardDef {
      static displayName = "Same";
      @field i = contains(Inner);
      @field made = contains(Inner, { computeVia: bxl(jq\`.i\`, { as: Inner }) });
    }
  `,
  'tainted.gts': `${IMPORTS}
    import { TargetCard } from "./target";
    export class Money extends FieldDef {
      @field t = linksTo(TargetCard);
      @field text = contains(StringField, { computeVia: bxl(jq\`.t.name\`) });
    }
    export class OnlyQuery extends CardDef {
      static displayName = "Only query";
      @field all = linksToMany(TargetCard, { query: { filter: { eq: { name: "x" } } } });
    }
    export class NamesQuery extends OnlyQuery {
      static displayName = "Names query";
      @field latest = linksTo(TargetCard, {
        searchable: true,
        computeVia: bxl(jq\`.all[0]\`),
      });
    }
    // The parser can't read \`target\`, so nothing is known about it.
    export class Hiding extends CardDef { @field target = makeField(); }
    export class LeftOut extends CardDef {
      static displayName = "Left out";
      @field hiding = linksTo(() => Hiding);
      @field latest = linksTo(TargetCard, {
        searchable: true,
        computeVia: bxl(jq\`.hiding.target\`),
      });
      @field money = contains(Money, {
        computeVia: bxl(jq\`{ t: .hiding.target }\`, { as: Money }),
      });
    }
  `,
  'unknown-parent.gts': `${IMPORTS}
    import { Away } from "https://another-server.test/away";
    export class Unknown extends Away {}
    export class StoresUnknown extends CardDef {
      static displayName = "Stores unknown";
      @field link = linksTo(Unknown);
    }
  `,
  // The declared types, which are ready whatever happens to the targets.
  'declared.gts': `${IMPORTS}
    export class Address extends FieldDef {
      static displayName = "Address";
      @field name = contains(StringField);
    }
    export class Person extends CardDef {
      static displayName = "Person";
      @field name = contains(StringField);
      @field address = contains(Address);
    }
    export class Holds extends CardDef {
      static displayName = "Holds";
      @field address = contains(Address);
      @field past = containsMany(Address);
      @field owner = linksTo(Person);
      @field ownerName = contains(StringField, { computeVia: bxl(jq\`.owner.name\`) });
      @field shown = linksTo(Person, { searchable: true });
      @field stored = linksTo(Person);
    }
  `,
  'subtypes.gts': `${IMPORTS}
    import { Address, Person } from "./declared";
    export class CanadianAddress extends Address {
      static displayName = "Canadian address";
      @field province = contains(StringField);
    }
    export class QuebecAddress extends CanadianAddress {
      static displayName = "Quebec address";
    }
    export class Employee extends Person {
      static displayName = "Employee";
      @field badge = contains(StringField);
    }
    class Secret extends CanadianAddress {}
    export class NamesSecret extends CardDef {
      static displayName = "Names secret";
      @field secret = contains(Secret);
    }
  `,
  'unexported.gts': `${IMPORTS}
    import { TargetField } from "./target";
    class Hidden extends FieldDef {
      @field now = contains(StringField, {
        computeVia: function () { return String(Date.now()); },
      });
    }
    export class HasHidden extends CardDef {
      static displayName = "Has hidden";
      @field hidden = contains(Hidden);
    }
    class Chain extends CardDef {
      static displayName = "Chain";
      @field next = linksTo(() => Chain);
    }
    class Deep5 extends FieldDef { @field held = contains(TargetField); }
    class Deep4 extends FieldDef { @field inner = contains(Deep5); }
    class Deep3 extends FieldDef { @field inner = contains(Deep4); }
    class Deep2 extends FieldDef { @field inner = contains(Deep3); }
    class Deep1 extends FieldDef { @field inner = contains(Deep2); }
    class Deep0 extends FieldDef { @field inner = contains(Deep1); }
    export class HasDeep extends CardDef {
      static displayName = "Has deep";
      @field deep = contains(Deep0);
    }
    export class HasChain extends CardDef {
      static displayName = "Has chain";
      @field first = linksTo(Chain);
      @field text = contains(StringField, {
        computeVia: bxl(jq\`.first | tostring\`),
      });
    }
  `,
};

// A computed field the translator can't express.
const CLOCK = `
  @field now = contains(StringField, {
    computeVia: function () { return String(Date.now()); },
  });
`;

const targetCard = ref('target', 'TargetCard');
const targetField = ref('target', 'TargetField');

// How each definition in `reaches.gts` reaches a target.
const REACHES: Record<string, RouteStep[]> = {
  ByAncestor: [{ by: 'ancestor', definition: targetCard }],
  ByField: [{ by: 'field', field: 'held', definition: targetField }],
  ByFieldOfField: [
    { by: 'field', field: 'holder', definition: ref('reaches', 'Holder') },
    { by: 'field', field: 'items', definition: targetField },
  ],
  ByFormula: [
    {
      by: 'formula',
      field: 'ownerName',
      definition: ref('reaches', 'ByFormula'),
    },
    { by: 'link', field: 'owner', definition: targetCard },
  ],
  ByRoute: [{ by: 'searchable-link', field: 'owner', definition: targetCard }],
};

function ref(module: string, name: string): CodeRef {
  return { module: rri(`${REALM}${module}`), name };
}

function baseRef(name: string): CodeRef {
  return { module: rri('@cardstack/base/card-api'), name };
}

module(basename(import.meta.filename), function (hooks) {
  let dbAdapter: PgAdapter;
  let files: Record<string, string>;

  setupDB(hooks, {
    beforeEach: async (_dbAdapter) => {
      dbAdapter = _dbAdapter;
      files = { ...FILES };
      for (let url of [REALM, baseRealm.url]) {
        await insertPermissions(dbAdapter, new URL(url), {
          '*': ['read'],
          '@owner:localhost': ['read', 'write', 'realm-owner'],
        });
      }
    },
  });

  // Reads the realm from `files`, and the base realm from this repository.
  function makeNodeDefinitions(indexerVersion = VERSION) {
    let virtualNetwork = createVirtualNetwork();
    return new NodeDefinitions({
      dbAdapter,
      virtualNetwork,
      matrixServerName: 'localhost',
      indexerVersion,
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

  // Builds modules and all they reach, and records a match on every
  // definition, as shadow jobs that find no difference do.
  async function matchAll(...modules: string[]) {
    let nodeDefinitions = makeNodeDefinitions();
    let built = await nodeDefinitions.build([
      ...modules.map((name) => `${REALM}${name}.gts`),
      // The type of a card's own file.
      `${baseRealm.url}json-file-def.gts`,
    ]);
    if (built.failed || built.errors) {
      throw new Error(`could not build ${modules.join(', ')}`);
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

  // Changes a file as an edit does, which drops the entries that reach it.
  async function edit(file: string, source: string) {
    files[file] = source;
    await dbAdapter.execute(
      `DELETE FROM modules WHERE resolved_realm_url = $1`,
      { bind: [REALM] },
    );
  }

  function routes(indexerVersion?: string) {
    return new DefinitionRoutes(dbAdapter, makeNodeDefinitions(indexerVersion));
  }

  test('a definition routes to Node when it and all its cards reach are trusted', async function (assert) {
    await matchAll('target', 'reaches');
    let pass = routes();
    for (let name of [...Object.keys(REACHES), 'Unread', 'Holder']) {
      let { route, definition, blocker } = await pass.routeOf(
        ref('reaches', name),
      );
      assert.strictEqual(route, 'node', name);
      assert.strictEqual(definition?.route, 'node', 'on the definition too');
      assert.strictEqual(blocker, undefined);
    }
    let stored = (await dbAdapter.execute(
      `SELECT DISTINCT e.value->'definition'->>'route' AS route
       FROM modules m, jsonb_each(m.definitions) e WHERE m.builder = 'node'`,
    )) as { route: string }[];
    assert.deepEqual(stored, [{ route: 'browser' }], 'no entry holds it');
  });

  // What makes the targets unready, and what the route says of them.
  const CAUSES: {
    cause: RouteCause;
    reasons: string[];
    source?: string;
    arrange?: () => Promise<void>;
  }[] = [
    {
      cause: 'rejected',
      reasons: ['reads-clock'],
      source: TARGETS.replaceAll(
        '@field name = contains(StringField);',
        `@field name = contains(StringField);${CLOCK}`,
      ),
    },
    {
      cause: 'unserved-realm',
      reasons: ['non-realm-definition'],
      source: TARGETS.replaceAll(
        '@field name = contains(StringField);',
        '@field name = contains(StringField); @field away = contains(Away);',
      ).replace(
        IMPORTS,
        `${IMPORTS} import { Away } from "https://another-server.test/away";`,
      ),
    },
    {
      cause: 'mismatch',
      reasons: [],
      arrange: () =>
        onVerdicts(['TargetCard', 'TargetField'], `verdict = 'mismatch'`),
    },
    {
      cause: 'never-checked',
      reasons: [],
      arrange: async () => {
        await dbAdapter.execute(
          `DELETE FROM shadow_definitions WHERE name LIKE 'Target%'`,
        );
      },
    },
    {
      cause: 'builder-changed',
      reasons: [],
      arrange: () =>
        onVerdicts(
          ['TargetCard', 'TargetField'],
          `definition_hash = 'built otherwise'`,
        ),
    },
  ];

  for (let { cause, reasons, source, arrange } of CAUSES) {
    test(`a definition routes to the browser when one it reaches is held back: ${cause}`, async function (assert) {
      if (source) {
        files['target.gts'] = source;
      }
      await matchAll('target', 'reaches');
      await arrange?.();
      let pass = routes();
      for (let [name, path] of Object.entries(REACHES)) {
        let { route, definition, blocker } = await pass.routeOf(
          ref('reaches', name),
        );
        assert.strictEqual(route, 'browser', name);
        assert.strictEqual(definition?.route, 'browser');
        assert.deepEqual(blocker, {
          definition: path[path.length - 1].definition,
          cause,
          reasons,
          path,
        });
      }
      assert.strictEqual(
        (await pass.routeOf(ref('reaches', 'Unread'))).route,
        'node',
        'a link that nothing reads does not count',
      );
      assert.deepEqual(
        (await pass.routeOf(targetCard)).blocker,
        { definition: targetCard, cause, reasons, path: [] },
        'the one held back names itself',
      );
    });
  }

  test('definitions that reach each other route to Node together, and to the browser when one is rejected', async function (assert) {
    await matchAll('loop', 'book');
    let ready = routes();
    let author = ref('loop', 'Author');
    let book = ref('book', 'Book');
    assert.strictEqual((await ready.routeOf(author)).route, 'node');
    assert.strictEqual((await ready.routeOf(book)).route, 'node');

    await edit(
      'book.gts',
      FILES['book.gts'].replace('@field author', `${CLOCK} @field author`),
    );
    let pass = routes();
    let notReady = {
      definition: book,
      cause: 'rejected' as const,
      reasons: ['reads-clock'],
    };
    assert.deepEqual((await pass.routeOf(author)).blocker, {
      ...notReady,
      path: [{ by: 'searchable-link', field: 'books', definition: book }],
    });
    assert.deepEqual((await pass.routeOf(book)).blocker, {
      ...notReady,
      path: [],
    });
  });

  test('a base realm type counts, and so does one that only the base realm’s own computed fields read', async function (assert) {
    await matchAll('target', 'reaches');
    await onVerdicts(['CardInfoField'], `verdict = 'mismatch'`);
    let byField = await routes().routeOf(ref('reaches', 'Unread'));
    assert.deepEqual(byField.blocker?.path, [
      { by: 'field', field: 'cardInfo', definition: baseRef('CardInfoField') },
    ]);

    await onVerdicts(['CardInfoField'], `verdict = 'match'`);
    await onVerdicts(['Theme'], `verdict = 'mismatch'`);
    let byRead = await routes().routeOf(ref('reaches', 'Unread'));
    assert.deepEqual(byRead.blocker, {
      definition: baseRef('Theme'),
      cause: 'mismatch',
      reasons: [],
      path: [
        {
          by: 'formula',
          field: 'cardTheme',
          definition: ref('reaches', 'Unread'),
        },
        {
          by: 'field',
          field: 'cardInfo',
          definition: baseRef('CardInfoField'),
        },
        { by: 'link', field: 'theme', definition: baseRef('Theme') },
      ],
    });
  });

  test('a formula that reads a linked card whole reaches what that card links to', async function (assert) {
    await matchAll('target', 'whole');
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    let pass = routes();
    let { blocker } = await pass.routeOf(ref('whole', 'ReadsWhole'));
    assert.strictEqual(blocker?.cause, 'mismatch');
    assert.deepEqual(blocker?.path, [
      {
        by: 'formula',
        field: 'text',
        definition: ref('whole', 'ReadsWhole'),
      },
      { by: 'link', field: 'middle', definition: ref('whole', 'Middle') },
      { by: 'link', field: 'owner', definition: targetCard },
    ]);
    assert.strictEqual(
      (await pass.routeOf(ref('whole', 'ReadsName'))).route,
      'node',
      'one that reads a single field of it does not',
    );
  });

  test('a read past a computed field reaches what its formula returned', async function (assert) {
    await matchAll('target', 'returned');
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    let pass = routes();
    for (let name of [
      'PastValue',
      'PastBuilt',
      'PastTwo',
      'PastWhole',
      'PastLink',
      'PastRoute',
    ]) {
      let { route, blocker } = await pass.routeOf(ref('returned', name));
      assert.strictEqual(route, 'browser', name);
      assert.deepEqual(blocker?.definition, targetCard, name);
    }
    assert.strictEqual(
      (await pass.routeOf(ref('returned', 'Holds'))).route,
      'node',
      'one that only holds the values reads nothing inside them',
    );
    assert.strictEqual(
      (await pass.routeOf(ref('returned', 'Endless'))).route,
      'node',
      'a computed field that reads itself ends',
    );
  });

  test('a value made an instance of another class inside what a formula builds counts as read', async function (assert) {
    await matchAll('target', 'shaped');
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    let pass = routes();
    let { blocker } = await pass.routeOf(ref('shaped', 'Nested'));
    assert.deepEqual(blocker?.definition, targetCard);
    assert.strictEqual(
      (await pass.routeOf(ref('shaped', 'Same'))).route,
      'node',
      'one that is already an instance of it is not copied',
    );
  });

  test('a query’s results do not count, but a computed field that names a query does', async function (assert) {
    await matchAll('target', 'tainted');
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    assert.strictEqual(
      (await routes().routeOf(ref('tainted', 'OnlyQuery'))).route,
      'node',
    );
    // Its formula can return before it reads the query.
    let namesQuery = await routes().routeOf(ref('tainted', 'NamesQuery'));
    assert.deepEqual(namesQuery.blocker?.definition, targetCard);
  });

  test('a computed field that reads a path nothing is known about does not count', async function (assert) {
    await matchAll('target', 'tainted');
    await onVerdicts(['TargetCard'], `verdict = 'mismatch'`);
    let leftOut = ref('tainted', 'LeftOut');
    assert.strictEqual((await routes().routeOf(leftOut)).route, 'node');
    await onVerdicts(['Money'], `verdict = 'mismatch'`);
    assert.deepEqual(
      (await routes().routeOf(leftOut)).blocker?.definition,
      ref('tainted', 'Money'),
      'but the type of one that is a compound value does',
    );
  });

  test('a link that nothing reads counts when its type could be a card’s or a file’s', async function (assert) {
    await matchAll('unknown-parent');
    let { blocker } = await routes().routeOf(
      ref('unknown-parent', 'StoresUnknown'),
    );
    let unknown = ref('unknown-parent', 'Unknown');
    assert.deepEqual(blocker?.definition, unknown);
    assert.deepEqual(blocker?.path, [
      { by: 'stored-link', field: 'link', definition: unknown },
    ]);
  });

  test('a type its module does not export is judged by itself and by the definition that names it', async function (assert) {
    await matchAll('target', 'unexported');
    let pass = routes();
    let hidden: CodeRef = {
      type: 'fieldOf',
      field: 'hidden',
      card: ref('unexported', 'HasHidden'),
    };
    assert.deepEqual(
      (await pass.routeOf(ref('unexported', 'HasHidden'))).blocker,
      {
        definition: hidden,
        cause: 'rejected',
        reasons: ['reads-clock'],
        path: [{ by: 'field', field: 'hidden', definition: hidden }],
      },
    );
    let chain: CodeRef = {
      type: 'fieldOf',
      field: 'first',
      card: ref('unexported', 'HasChain'),
    };
    assert.deepEqual(
      (await pass.routeOf(ref('unexported', 'HasChain'))).blocker,
      undefined,
      'one that links to itself, read whole',
    );
    assert.strictEqual((await pass.routeOf(chain)).route, 'node');
    let deep = ref('unexported', 'HasDeep');
    assert.strictEqual((await pass.routeOf(deep)).route, 'node');
    await onVerdicts(['TargetField'], `verdict = 'mismatch'`);
    let { blocker } = await routes().routeOf(deep);
    assert.deepEqual(blocker?.definition, targetField, 'however deep it is');
    assert.strictEqual(blocker?.path.length, 7);
    await onVerdicts(['HasChain'], `verdict = 'mismatch'`);
    assert.deepEqual((await routes().routeOf(chain)).blocker, {
      definition: ref('unexported', 'HasChain'),
      cause: 'mismatch',
      reasons: [],
      path: [],
    });
  });

  // The blocker of a card of `Holds` that a Node visit has just indexed.
  // `cards` are those its links name.
  async function blockerOfHolds(
    resource: Partial<LooseCardResource>,
    cards: Record<string, LooseCardResource> = {},
  ) {
    let nodeDefinitions = makeNodeDefinitions();
    let pass = new DefinitionRoutes(dbAdapter, nodeDefinitions);
    let holds = ref('declared', 'Holds');
    if ((await pass.routeOf(holds)).route !== 'node') {
      throw new Error('the definition of the card is held back itself');
    }
    let virtualNetwork = createVirtualNetwork();
    let producer = new NodeIndexVisitProducer({
      version: VERSION,
      definitions: nodeDefinitions.definitionsFor('@owner:localhost'),
      unresolveURL: (url) => virtualNetwork.unresolveURL(url),
      resolveURL: (reference, base) =>
        virtualNetwork.resolveURL(reference, base),
      iconsURL: 'https://icons.test',
    });
    let card = {
      type: 'card',
      ...resource,
      meta: { adoptsFrom: holds, ...resource.meta },
    } as LooseCardResource;
    let content = JSON.stringify({ data: card });
    let visit = await producer.produce({
      url: new URL(`${REALM}holds.json`),
      realmURL: new URL(REALM),
      claimedAt: Date.now(),
      fileRead: {
        localPath: 'holds.json',
        content,
        bytes: new TextEncoder().encode(content),
        parsedCardResource: card,
        lastModified: 0,
        resourceCreatedAt: 0,
        isModule: false,
        fileContentHash: undefined,
        fileContentSize: undefined,
        readSteps: {},
        startedAt: 0,
        endedAt: 0,
      },
      links: {
        async read(id) {
          let data = cards[id.slice(REALM.length)];
          return data
            ? {
                status: 'found',
                fileURL: `${id}.json`,
                content: JSON.stringify({ data }),
                sourceContentHash: null,
                types: null,
                offSnapshot: false,
              }
            : { status: 'not-found' };
        },
        async readFile() {
          return { status: 'not-found' };
        },
        async realmOf() {
          return REALM;
        },
        async linkStatuses(targets) {
          return targets.map(() => ({ status: 'found' }));
        },
        offSnapshotReads: [],
        crossRealmReads: [],
        sameRealmReads: [],
      } as LinkedCardReader,
    } as IndexVisitInput);
    return await pass.blockerOfCard(visit.definitions);
  }

  function cardOf(
    module: string,
    name: string,
    more: Partial<LooseCardResource> = {},
  ) {
    return {
      type: 'card',
      attributes: { name: 'A' },
      ...more,
      meta: { adoptsFrom: ref(module, name), ...more.meta },
    } as LooseCardResource;
  }

  const canadian = ref('subtypes', 'CanadianAddress');
  const employee = ref('subtypes', 'Employee');
  const linkTo = (field: string) => ({
    relationships: { [field]: { links: { self: `${REALM}ann` } } },
  });
  // How a card holds a value of a subtype, and which subtype.
  const HOLDINGS: Record<
    string,
    {
      subtype: CodeRef;
      card: Partial<LooseCardResource>;
      cards?: Record<string, LooseCardResource>;
    }
  > = {
    'a contained value': {
      subtype: canadian,
      card: {
        attributes: { address: { name: 'A' } },
        meta: { fields: { address: { adoptsFrom: canadian } } } as any,
      },
    },
    'an item of a list': {
      subtype: canadian,
      card: {
        attributes: { past: [{ name: 'A' }, { name: 'B' }] },
        meta: { fields: { past: [{}, { adoptsFrom: canadian }] } } as any,
      },
    },
    'a linked card a formula reads': {
      subtype: employee,
      card: linkTo('owner'),
      cards: { ann: cardOf('subtypes', 'Employee') },
    },
    'a linked card a route expands': {
      subtype: employee,
      card: linkTo('shown'),
      cards: { ann: cardOf('subtypes', 'Employee') },
    },
    'a value in a linked card': {
      subtype: canadian,
      card: linkTo('shown'),
      cards: {
        ann: cardOf('declared', 'Person', {
          attributes: { address: { name: 'A' } },
          meta: { fields: { address: { adoptsFrom: canadian } } } as any,
        }),
      },
    },
  };

  test('a card that holds a value of a subtype stays on Node only when the subtype is ready', async function (assert) {
    await matchAll('declared', 'subtypes');
    let rejected = FILES['subtypes.gts'].replace(
      /@field (province|badge)/g,
      `${CLOCK} @field $1`,
    );
    for (let [how, { subtype, card, cards }] of Object.entries(HOLDINGS)) {
      await edit('subtypes.gts', FILES['subtypes.gts']);
      assert.strictEqual(await blockerOfHolds(card, cards), undefined, how);

      await onVerdicts(['CanadianAddress', 'Employee'], `verdict = 'mismatch'`);
      assert.deepEqual(
        await blockerOfHolds(card, cards),
        {
          used: subtype,
          definition: subtype,
          cause: 'mismatch',
          reasons: [],
          path: [],
        },
        `${how}, mismatched`,
      );
      await onVerdicts(['CanadianAddress', 'Employee'], `verdict = 'match'`);

      await edit('subtypes.gts', rejected);
      let blocker = await blockerOfHolds(card, cards);
      assert.deepEqual(blocker?.definition, subtype, `${how}, rejected`);
      assert.strictEqual(blocker?.cause, 'rejected');
      assert.deepEqual(blocker?.reasons, ['reads-clock']);
      assert.strictEqual(
        await blockerOfHolds({ attributes: {} }),
        undefined,
        'the other cards of the definition stay on Node',
      );
    }
  });

  test('a subtype behind a link that nothing reads doesn’t hold a card back', async function (assert) {
    await matchAll('declared', 'subtypes');
    await onVerdicts(['Employee'], `verdict = 'mismatch'`);
    assert.strictEqual(
      await blockerOfHolds(linkTo('stored'), {
        ann: cardOf('subtypes', 'Employee'),
      }),
      undefined,
    );
  });

  test('a card is held back by what its subtype extends', async function (assert) {
    await matchAll('declared', 'subtypes');
    let quebec = ref('subtypes', 'QuebecAddress');
    let card = {
      attributes: { address: { name: 'A' } },
      meta: { fields: { address: { adoptsFrom: quebec } } } as any,
    };
    let path = [{ by: 'ancestor' as const, definition: canadian }];
    await onVerdicts(['CanadianAddress'], `verdict = 'mismatch'`);
    assert.deepEqual(await blockerOfHolds(card), {
      used: quebec,
      definition: canadian,
      cause: 'mismatch',
      reasons: [],
      path,
    });
    await onVerdicts(['CanadianAddress'], `verdict = 'match'`);

    // The subtype is rejected as well, for what it inherits.
    await edit(
      'subtypes.gts',
      FILES['subtypes.gts'].replace(
        '@field province',
        `${CLOCK} @field province`,
      ),
    );
    assert.deepEqual(await blockerOfHolds(card), {
      used: quebec,
      definition: canadian,
      cause: 'rejected',
      reasons: ['reads-clock'],
      path,
    });
  });

  test('a card is held back by a subtype whose only fault is a type it names', async function (assert) {
    await matchAll('declared', 'subtypes');
    await edit(
      'subtypes.gts',
      `${FILES['subtypes.gts']}
      import { fieldSerializer, primitive } from "@cardstack/runtime-common";
      export class Odd extends FieldDef {
        static [primitive]: string;
        static [fieldSerializer] = "unheard-of";
      }
      export class OddAddress extends Address {
        @field odd = contains(Odd);
      }`,
    );
    let odd = ref('subtypes', 'OddAddress');
    let blocker = await blockerOfHolds({
      attributes: { address: { name: 'A' } },
      meta: { fields: { address: { adoptsFrom: odd } } } as any,
    });
    assert.deepEqual(blocker?.used, odd);
    assert.deepEqual(blocker?.definition, odd);
    assert.deepEqual(blocker?.reasons, ['unknown-serializer']);
  });

  test('a card is held back by what vouches for an unexported subtype', async function (assert) {
    await matchAll('declared', 'subtypes');
    let namesSecret = ref('subtypes', 'NamesSecret');
    let card = {
      attributes: { address: { name: 'A' } },
      meta: {
        fields: {
          address: {
            adoptsFrom: { type: 'fieldOf', field: 'secret', card: namesSecret },
          },
        },
      } as any,
    };
    assert.strictEqual(await blockerOfHolds(card), undefined);
    await onVerdicts(['NamesSecret'], `verdict = 'mismatch'`);
    assert.deepEqual((await blockerOfHolds(card))?.definition, namesSecret);
    await onVerdicts(['NamesSecret'], `verdict = 'match'`);
    await onVerdicts(['CanadianAddress'], `verdict = 'mismatch'`);
    assert.deepEqual(
      (await blockerOfHolds(card))?.definition,
      canadian,
      'or by one that the subtype extends',
    );
  });

  test('a definition that is not there routes to the browser', async function (assert) {
    await matchAll('target');
    let pass = routes();
    assert.deepEqual(await pass.routeOf(ref('target', 'Gone')), {
      route: 'browser',
      blocker: {
        definition: ref('target', 'Gone'),
        cause: 'not-built',
        reasons: [],
        path: [],
      },
    });
    let away = {
      module: rri('https://another-server.test/away'),
      name: 'Away',
    };
    assert.strictEqual(
      (await pass.routeOf(away)).blocker?.cause,
      'unserved-realm',
    );
  });

  test('an edit leaves the route on Node until a check finds a difference, which says when the sources changed', async function (assert) {
    await matchAll('target', 'reaches');
    let byRoute = ref('reaches', 'ByRoute');

    // An edit that is undone leaves no time behind.
    let changedAt = async () =>
      (
        (await dbAdapter.execute(
          `SELECT sources_changed_at FROM shadow_definitions
           WHERE name = 'TargetCard'`,
        )) as { sources_changed_at: string | null }[]
      )[0].sources_changed_at;
    await edit('target.gts', TARGETS.replaceAll('@field name', '@field title'));
    assert.strictEqual((await routes().routeOf(targetCard)).route, 'node');
    assert.notStrictEqual(await changedAt(), null);
    await edit('target.gts', TARGETS);
    assert.strictEqual((await routes().routeOf(targetCard)).route, 'node');
    assert.strictEqual(await changedAt(), null);

    let beforeEdit = Date.now();
    await edit(
      'target.gts',
      TARGETS.replaceAll(
        '@field name',
        '@field nick = contains(StringField); @field name',
      ),
    );
    assert.strictEqual((await routes().routeOf(byRoute)).route, 'node');
    let firstBuilt = Date.now();

    // A second edit before any check doesn't move the time.
    await edit(
      'target.gts',
      TARGETS.replaceAll(
        '@field name',
        '@field alias = contains(StringField); @field name',
      ),
    );
    assert.strictEqual((await routes().routeOf(byRoute)).route, 'node');

    // A tab that builds the target's definitions some other way.
    let nodeDefinitions = makeNodeDefinitions();
    let tab: DefinitionBuilder = {
      name: 'tab',
      version: '',
      async build({ moduleURL }) {
        let node = await nodeDefinitions.entryOf(moduleURL);
        let definitions = structuredClone(node!.entry.definitions);
        for (let entry of Object.values(definitions)) {
          if (entry.type === 'definition') {
            entry.definition.displayName = 'Another name';
          }
        }
        return { status: 'ready', definitions, deps: node!.entry.deps };
      },
    };
    let checked = await checkDefinitionParity([`${REALM}target.gts`], {
      dbAdapter,
      nodeDefinitions,
      tabLookup: new CachingDefinitionLookup(
        dbAdapter,
        tab,
        createVirtualNetwork(),
      ),
      jobId: null,
    });
    assert.strictEqual(checked.verdicts.mismatch, 2);

    let { route, blocker } = await routes().routeOf(byRoute);
    assert.strictEqual(route, 'browser');
    let { sourcesChangedAt, ...rest } = blocker!;
    assert.deepEqual(rest, {
      definition: targetCard,
      cause: 'mismatch',
      reasons: [],
      path: REACHES.ByRoute,
    });
    assert.true(sourcesChangedAt! >= beforeEdit, 'not before the first edit');
    assert.true(sourcesChangedAt! <= firstBuilt, 'from the first edit');
  });
});
