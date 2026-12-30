import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { readdirSync, readFileSync } from 'fs';
import { rri, type LooseCardResource } from '@cardstack/runtime-common';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveDefinition } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  LowerOperations,
  ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import type { IndexVisitInput } from '@cardstack/runtime-common/index-runner/index-visit-producer';
import type { LinkedCardReader } from '@cardstack/runtime-common/index-runner/linked-card-reader';
import {
  NodeIndexVisitProducer,
  type NodeIndexVisitOptions,
} from '@cardstack/runtime-common/node-indexer/index-visit';
import {
  rankCodemodBlockers,
  type RankedRealm,
  type RowGroup,
} from '../lib/codemod-ranking.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { readModule, REPO_REALMS } from './helpers/definition-resolver.ts';

const BASE = '@cardstack/base/';
const CATALOG = '@cardstack/catalog/';
const CATALOG_URL = 'https://app.example/catalog/';
const GARDEN = 'https://app.example/garden/';
const SITE = 'https://garden.site.example/';

const IMPORTS = `import { CardDef, FieldDef, contains, field, linksTo } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;

function computed(name: string, body: string): string {
  return `  @field ${name} = contains(StringField, { computeVia() { ${body} } });\n`;
}

function sourcesIn(dir: string, under = ''): [string, string][] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap(
    (entry): [string, string][] => {
      let path = `${under}${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === 'node_modules' ? [] : sourcesIn(dir, `${path}/`);
      }
      return /\.g?ts$/.test(path) && !path.endsWith('.d.ts')
        ? [[path, readFileSync(join(dir, path), 'utf8')]]
        : [];
    },
  );
}

const base: RankedRealm = {
  realm: BASE,
  aliases: ['https://app.example/base/'],
  kind: 'platform',
  modules: new Map(sourcesIn(REPO_REALMS[BASE])),
};

function realm(
  address: string,
  files: Record<string, string>,
  options: Partial<RankedRealm> = {},
): RankedRealm {
  return {
    realm: address,
    aliases: [],
    kind: 'other',
    modules: new Map(Object.entries(files)),
    ...options,
  };
}

function rows(
  counts: Record<string, number>,
  address: string = GARDEN,
): RowGroup[] {
  return Object.entries(counts).map(([type, count]) => ({
    realm: address,
    type: address + type,
    rows: count,
  }));
}

// Whether a visit of a `case/Root` card with `links` set is refused for a
// definition. Every link leads to a card of the type its field declares.
async function isRejectedInNode(
  realms: RankedRealm[],
  links: string[],
): Promise<boolean> {
  let sourceOf = (identifier: string) => {
    let found = realms.find(({ realm }) => identifier.startsWith(realm));
    if (!found) {
      return 'non-realm';
    }
    for (let extension of ['.gts', '.ts']) {
      let url = identifier + extension;
      let source = found.modules.get(url.slice(found.realm.length));
      if (source !== undefined) {
        return { url, source };
      }
    }
    return 'missing';
  };
  let context: ResolverContext = {
    async lookupModule(identifier) {
      let found = sourceOf(identifier);
      return typeof found === 'string'
        ? (found as 'missing' | 'non-realm')
        : await readModule(found.url, found.source);
    },
    lookupIconModuleIR: lookupPlatformIconModuleIR,
    lowerOperations: lowerOperationDeclarations as LowerOperations,
  };
  let card = (type: string, relationships: string[]): LooseCardResource => ({
    type: 'card',
    attributes: {},
    relationships: Object.fromEntries(
      relationships.map((name) => [
        name,
        { links: { self: `${GARDEN}${name}` } },
      ]),
    ),
    meta: { adoptsFrom: { module: rri(`${GARDEN}case`), name: type } },
  });
  let reader: LinkedCardReader = {
    async read(id) {
      let name = id.replace(/\.json$/, '').slice(GARDEN.length);
      let type = name[0].toUpperCase() + name.slice(1);
      return {
        status: 'found',
        fileURL: `${GARDEN}${name}.json`,
        content: JSON.stringify({
          data: card(type, type === 'Middle' ? ['leaf'] : []),
        }),
        sourceContentHash: null,
        types: null,
        offSnapshot: false,
      };
    },
    async readFile() {
      return { status: 'not-found' };
    },
    async realmOf() {
      return { url: GARDEN, isIndexingRealm: true };
    },
    async linkStatuses(targets) {
      return targets.map(() => ({ status: 'ok' })) as any;
    },
    offSnapshotReads: [],
    crossRealmReads: [],
    sameRealmReads: [],
  };
  let resource = card('Root', links);
  let content = JSON.stringify({ data: resource });
  let result = await new NodeIndexVisitProducer({
    version: 'test',
    definitions: {
      ...context,
      async lookup(ref) {
        let resolved = await resolveDefinition(ref, context);
        if (!resolved || 'error' in resolved) {
          throw new Error(`no definition for ${JSON.stringify(ref)}`);
        }
        return { ...resolved, built: true };
      },
    },
    realmInfo: {},
    unresolveURL: (url) => url,
    resolveURL: (reference: string, relativeTo?: any) =>
      new URL(reference, relativeTo),
    iconsURL: 'https://icons.example',
  } as NodeIndexVisitOptions).produce({
    url: new URL(`${GARDEN}root.json`),
    realmURL: new URL(GARDEN),
    fileRead: {
      localPath: 'root.json',
      content,
      bytes: new TextEncoder().encode(content),
      lastModified: 0,
      resourceCreatedAt: 0,
      isModule: false,
      parsedCardResource: resource,
      readSteps: {},
      startedAt: 0,
      endedAt: 0,
    },
    claimedAt: 0,
    links: reader,
  } as unknown as IndexVisitInput);
  let error = result.card?.error;
  if (error && !result.rejected) {
    throw new Error(error.error.message);
  }
  return Boolean(result.rejected);
}

const PLANT = `${IMPORTS}
export class Plant extends CardDef {
  @field name = contains(StringField);
${computed('slug', 'return structuredClone(this.name).notAMethod();')}}
`;

module(basename(import.meta.filename), function () {
  test('a body with two reasons counts under both, and alone under neither', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'plant.gts': PLANT,
          'pot.gts': `${IMPORTS}
export class Pot extends CardDef {
  @field name = contains(StringField);
${computed('slug', 'return this.name.notAMethod();')}}
export class Tool extends CardDef {
  @field name = contains(StringField);
${computed('copy', 'return this.name;')}}
`,
        }),
      ],
      rows({ 'plant/Plant': 10, 'pot/Pot': 3, 'pot/Tool': 100 }),
    );

    assert.deepEqual(ranking.rows, { total: 113, matched: 113, heldBack: 13 });
    assert.deepEqual(ranking.codes, [
      {
        code: 'method-call',
        rows: 13,
        rowsAlone: 3,
        rowsFrom: { catalog: 0, copy: 0, other: 13 },
        places: 2,
      },
      {
        code: 'unsupported-builtin',
        rows: 10,
        rowsAlone: 0,
        rowsFrom: { catalog: 0, copy: 0, other: 10 },
        places: 1,
      },
    ]);
    assert.deepEqual(
      ranking.names.map(({ name, rows, rowsAlone }) => [name, rows, rowsAlone]),
      [
        ['.notAMethod', 13, 3],
        ['structuredClone', 10, 0],
      ],
    );
    assert.deepEqual(ranking.places, [
      {
        place: `${GARDEN}plant#Plant`,
        origin: 'other',
        fields: ['slug'],
        codes: ['method-call', 'unsupported-builtin'],
        rows: 10,
        rowsAlone: 10,
      },
      {
        place: `${GARDEN}pot#Pot`,
        origin: 'other',
        fields: ['slug'],
        codes: ['method-call'],
        rows: 3,
        rowsAlone: 3,
      },
    ]);
    assert.deepEqual(
      ranking.realms.map(({ realm, rows, summary }) => [
        realm,
        rows,
        summary.definitions,
      ]),
      [
        [
          GARDEN,
          113,
          {
            converted: 1,
            'partly-converted': 0,
            commented: 2,
            'not-converted': 0,
          },
        ],
      ],
    );
  });

  test('a definition with several faults is one place, and so is a function', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'text.ts': `export function shout(s: string) {
  if (s.notAMethod()) {
    return s.notAMethod();
  }
  return s;
}
`,
          'plant.gts': `${IMPORTS}
import { shout } from './text';
export class Plant extends CardDef {
  @field name = contains(StringField);
${computed('slug', 'return this.name.notAMethod();')}${computed('path', 'return this.name.notAMethod();')}}
export class Sign extends CardDef {
  @field name = contains(StringField);
${computed('text', 'return shout(this.name);')}}
`,
        }),
      ],
      rows({ 'plant/Plant': 10, 'plant/Sign': 3 }),
    );

    assert.deepEqual(
      ranking.places.map(({ place, fields, rowsAlone }) => [
        place,
        fields,
        rowsAlone,
      ]),
      [
        [`${GARDEN}plant#Plant`, ['path', 'slug'], 10],
        [`${GARDEN}text#shout`, [], 3],
      ],
    );
    assert.deepEqual(
      ranking.codes.map(({ code, places }) => [code, places]),
      [['method-call', 2]],
    );
  });

  test('the options object of a call counts as part of the call', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'plant.gts': `${IMPORTS}import { pick } from 'https://cdn.example/pick';
export class Dated extends CardDef {
  @field name = contains(StringField);
${computed('day', `return new Date(this.name).toLocaleDateString('en-US', { month: 'short' } as any);`)}}
export class Built extends CardDef {
  @field name = contains(StringField);
${computed('text', 'return { ...{ a: this.name } }.a.notAMethod();')}}
export class Picked extends CardDef {
  @field name = contains(StringField);
${computed('text', 'return pick({ a: this.name });')}}
`,
        }),
      ],
      rows({ 'plant/Dated': 10, 'plant/Built': 3, 'plant/Picked': 1 }),
    );

    assert.deepEqual(
      ranking.places.map(({ place, codes }) => [place, codes]),
      [
        [`${GARDEN}plant#Dated`, ['reads-zone-or-locale']],
        [`${GARDEN}plant#Built`, ['method-call', 'object-literal']],
        [`${GARDEN}plant#Picked`, ['helper-call', 'object-literal']],
      ],
      "an object the call is made on, or given to an author's function, is its own reason",
    );
  });

  test('a card is held back by what its links and fields lead to when its indexing reads them', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'plant.gts': PLANT,
          'label.gts': `${IMPORTS}
export class Label extends FieldDef {
  @field text = contains(StringField);
${computed('shout', 'return this.text.notAMethod();')}}
`,
          'bed.gts': `${IMPORTS}
import { Plant } from './plant';
import { Label } from './label';
export class Searched extends CardDef {
  @field plant = linksTo(() => Plant, { searchable: 'name' });
}
export class Through extends CardDef {
  @field bed = linksTo(() => Searched, { searchable: 'plant.name' });
}
export class Formula extends CardDef {
  @field plant = linksTo(() => Plant);
${computed('plantName', 'return this.plant?.name;')}}
export class Labelled extends CardDef {
  @field label = contains(Label);
}
export class Linked extends CardDef {
  @field plant = linksTo(() => Plant);
}
`,
        }),
      ],
      rows({
        'bed/Searched': 1,
        'bed/Through': 10,
        'bed/Formula': 100,
        'bed/Labelled': 1000,
        'bed/Linked': 10000,
      }),
    );

    assert.deepEqual(
      ranking.places.map(({ place, rows }) => [place, rows]),
      [
        [`${GARDEN}label#Label`, 1000],
        [`${GARDEN}plant#Plant`, 111],
      ],
      'a link that indexing only stores adds nothing',
    );
    assert.strictEqual(ranking.rows.heldBack, 1111);
  });

  test('it holds back the same cards as a Node index visit', async function (assert) {
    // Each file's `Root` is indexed with every link set.
    let rejected = `@field name = contains(StringField);
${computed('slug', 'return this.name.notAMethod();')}`;
    let cases: Record<string, { source: string; links: string[] }> = {
      'a stored link': {
        links: ['leaf'],
        source: `export class Leaf extends CardDef { ${rejected} }
export class Root extends CardDef { @field leaf = linksTo(() => Leaf); }`,
      },
      'a stored link to a type only its module names': {
        links: ['leaf'],
        source: `class Leaf extends CardDef { ${rejected} }
export class Root extends CardDef { @field leaf = linksTo(() => Leaf); }`,
      },
      'a stored link to a class of a package': {
        links: ['leaf'],
        source: `import { Outside } from 'https://cdn.example/outside';
export class Leaf extends Outside { ${rejected} }
export class Root extends CardDef { @field leaf = linksTo(() => Leaf); }`,
      },
      'a searchable link': {
        links: ['leaf'],
        source: `export class Leaf extends CardDef { ${rejected} }
export class Root extends CardDef { @field leaf = linksTo(() => Leaf, { searchable: true }); }`,
      },
      "a searchable link's own searchable link": {
        links: ['middle'],
        source: `export class Bad extends FieldDef { ${rejected} }
export class Leaf extends CardDef { @field bad = contains(Bad); }
export class Middle extends CardDef { @field leaf = linksTo(() => Leaf, { searchable: true }); }
export class Root extends CardDef { @field middle = linksTo(() => Middle, { searchable: true }); }`,
      },
      'a searchable route through a link': {
        links: ['middle'],
        source: `export class Bad extends FieldDef { ${rejected} }
export class Leaf extends CardDef { @field bad = contains(Bad); }
export class Middle extends CardDef { @field leaf = linksTo(() => Leaf); }
export class Root extends CardDef { @field middle = linksTo(() => Middle, { searchable: 'leaf' }); }`,
      },
      'a formula through a link': {
        links: ['middle'],
        source: `export class Leaf extends CardDef { ${rejected} }
export class Middle extends CardDef { @field leaf = linksTo(() => Leaf); }
export class Root extends CardDef {
  @field middle = linksTo(() => Middle);
${computed('name', 'return this.middle?.leaf?.name;')}}`,
      },
      'a formula beside a link': {
        links: ['middle'],
        source: `export class Bad extends FieldDef { ${rejected} }
export class Leaf extends CardDef { @field bad = contains(Bad); @field name = contains(StringField); }
export class Middle extends CardDef {
  @field name = contains(StringField);
  @field leaf = linksTo(() => Leaf);
${computed('leafName', 'return this.leaf?.name;')}}
export class Root extends CardDef {
  @field middle = linksTo(() => Middle);
${computed('middleName', 'return this.middle?.name;')}}`,
      },
      "a formula through a link's formula": {
        links: ['middle'],
        source: `export class Bad extends FieldDef { ${rejected} }
export class Leaf extends CardDef { @field bad = contains(Bad); @field name = contains(StringField); }
export class Middle extends CardDef {
  @field leaf = linksTo(() => Leaf);
${computed('leafName', 'return this.leaf?.name;')}}
export class Root extends CardDef {
  @field middle = linksTo(() => Middle);
${computed('name', 'return this.middle?.leafName;')}}`,
      },
      'a formula that names a query': {
        links: ['leaf'],
        source: `export class Leaf extends CardDef { ${rejected} }
export class Root extends CardDef {
  @field leaf = linksTo(() => Leaf);
  @field first = linksTo(() => Leaf, { query: { filter: { eq: { name: 'x' } } } });
${computed('name', 'return this.leaf?.name ?? this.first?.name;')}}`,
      },
      'a contained type': {
        links: [],
        source: `export class Bad extends FieldDef { ${rejected} }
export class Root extends CardDef { @field bad = contains(Bad); }`,
      },
    };
    let ranked: Record<string, boolean> = {};
    let visited: Record<string, boolean> = {};
    for (let [name, { source, links }] of Object.entries(cases)) {
      let garden = realm(GARDEN, { 'case.gts': `${IMPORTS}\n${source}` });
      let { rows: counted } = await rankCodemodBlockers(
        [base, garden],
        rows({ 'case/Root': 1 }),
      );
      ranked[name] = counted.heldBack === 1;
      visited[name] = await isRejectedInNode([base, garden], links);
    }
    assert.deepEqual(ranked, visited);
    assert.deepEqual(visited, {
      'a stored link': false,
      'a stored link to a type only its module names': true,
      'a stored link to a class of a package': true,
      'a searchable link': true,
      "a searchable link's own searchable link": false,
      'a searchable route through a link': true,
      'a formula through a link': true,
      'a formula beside a link': false,
      "a formula through a link's formula": true,
      'a formula that names a query': true,
      'a contained type': true,
    });
  });

  test("a type its module doesn't export can link to itself", async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'tree.gts': `${IMPORTS}
class Branch extends CardDef {
  @field name = contains(StringField);
  @field parent = linksTo(() => Branch, { searchable: true });
${computed('slug', 'return this.name.notAMethod();')}}
export class Tree extends CardDef {
  @field branch = linksTo(() => Branch, { searchable: 'name' });
}
`,
        }),
      ],
      rows({ 'tree/Tree': 1 }),
    );

    assert.deepEqual(
      ranking.places.map(({ place, rows }) => [place, rows]),
      [[`${GARDEN}tree#Branch`, 1]],
    );
  });

  test("the catalog's code and copies of it are told from the rest", async function (assert) {
    let gauge = `export class Gauge extends CardDef {
  @field name = contains(StringField);
${computed('slug', 'return this.name.notAMethod();')}}
`;
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(
          CATALOG,
          { 'gauge.gts': IMPORTS + gauge },
          { kind: 'catalog', aliases: [CATALOG_URL] },
        ),
        realm(GARDEN, {
          'pasted.gts': `${IMPORTS}// The class alone is a copy.\n${gauge}`,
          'edited.gts': IMPORTS + gauge.replace('slug', 'path'),
          'mine.gts': `import { Gauge } from '${CATALOG_URL}gauge';
export class Mine extends Gauge {}
`,
        }),
      ],
      [
        ...rows({ 'gauge/Gauge': 1 }, CATALOG),
        ...rows({ 'pasted/Gauge': 10, 'edited/Gauge': 100, 'mine/Mine': 1000 }),
      ],
    );

    assert.deepEqual(
      ranking.codes.map(({ code, rowsFrom }) => [code, rowsFrom]),
      [['method-call', { catalog: 1001, copy: 10, other: 100 }]],
    );
    assert.deepEqual(
      ranking.places.map(({ place, origin, rows }) => [place, origin, rows]),
      [
        [`${CATALOG}gauge#Gauge`, 'catalog', 1001],
        [`${GARDEN}edited#Gauge`, 'other', 100],
        [`${GARDEN}pasted#Gauge`, 'copy', 10],
      ],
      'a card that extends a catalog class is held back by the class',
    );
  });

  test("a published realm's rows count, and only its source realm is converted", async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, { 'plant.gts': PLANT }),
        realm(SITE, { 'plant.gts': PLANT }, { kind: 'published' }),
      ],
      [...rows({ 'plant/Plant': 1 }), ...rows({ 'plant/Plant': 10 }, SITE)],
    );

    assert.deepEqual(ranking.rows, { total: 11, matched: 11, heldBack: 11 });
    assert.deepEqual(
      ranking.realms.map(({ realm, rows }) => [realm, rows]),
      [[GARDEN, 1]],
    );
  });

  test('a row whose type is no definition of the realms is counted as unmatched', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [base, realm(GARDEN, { 'plant.gts': PLANT })],
      [
        { realm: GARDEN, type: null, rows: 1 },
        ...rows({ 'gone/Gone': 10, 'plant/Gone': 100 }),
        ...rows({ 'plant/Plant': 1000 }, 'https://elsewhere.example/'),
      ],
    );

    assert.deepEqual(ranking.rows, { total: 1111, matched: 0, heldBack: 0 });
  });

  test('code that is only valid in a class is ranked', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'plant.gts': `${IMPORTS}
export class Plant extends CardDef {
  #tag = 'x';
${computed('tag', 'return this.#tag.notAMethod();')}${computed('text', 'return super.toString().notAMethod();')}${computed('made', 'return String(new.target).notAMethod();')}}
`,
        }),
      ],
      rows({ 'plant/Plant': 1 }),
    );
    assert.deepEqual(
      ranking.names
        .filter(({ code }) => code === 'method-call')
        .map(({ name }) => name),
      ['.notAMethod', '.toString'],
    );
  });

  test('a module nested too deeply to parse is counted and stops nothing', async function (assert) {
    let deep = `const DEEP = ${Array(20_000).fill("'a'").join(' + ')};\n`;
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(CATALOG, { 'deep.ts': deep }, { kind: 'catalog' }),
        realm(GARDEN, {
          'plant.gts': PLANT,
          'deep.gts': `${PLANT}${deep}`,
        }),
      ],
      rows({ 'plant/Plant': 1, 'deep/Plant': 10 }),
    );
    assert.deepEqual(ranking.rows, { total: 11, matched: 1, heldBack: 1 });
    assert.strictEqual(ranking.tooDeep, 2);
  });

  test('a card whose module needs one that is missing is held back by it', async function (assert) {
    let ranking = await rankCodemodBlockers(
      [
        base,
        realm(GARDEN, {
          'shed.gts': `import { Building } from './building';
export class Shed extends Building {}
`,
        }),
      ],
      rows({ 'shed/Shed': 5 }),
    );

    assert.deepEqual(
      ranking.places.map(({ place, codes, rows }) => [place, codes, rows]),
      [[`${GARDEN}building`, ['module-error'], 5]],
    );
  });
});
