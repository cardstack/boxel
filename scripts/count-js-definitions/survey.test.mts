// node --test scripts/count-js-definitions/survey.test.mts
//
// The fixtures are two small realms: a catalog with a factory, a realm
// primitive and a card built with the factory, and a user realm with one
// module per category (plus forms that must not count), including a
// byte-for-byte copy of the catalog card.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';

import { readCopyRows } from './count.mts';
import {
  type ModuleRecord,
  moduleRecord,
  type Realm,
  readSerializerRegistry,
  type RowGroup,
  survey,
} from './survey.mts';

const CATALOG = 'https://app.boxel.ai/catalog/';
const USER = 'https://realm.test/user/';
const PUBLISHED = 'https://realm.test/published/';
const fixtures = join(import.meta.dirname, 'tests', 'fixtures');

function load(realm: Realm, dir: string, out: ModuleRecord[], root = dir) {
  for (let name of readdirSync(dir)) {
    let path = join(dir, name);
    if (statSync(path).isDirectory()) {
      load(realm, path, out, root);
    } else {
      let rel = relative(root, path);
      out.push(
        moduleRecord(realm.url + rel, realm, readFileSync(path, 'utf8')),
      );
    }
  }
}

function run(rows: RowGroup[] = []) {
  let catalog = { url: CATALOG, catalog: true };
  let user = { url: USER, catalog: false };
  // a published copy of the user realm
  let published = { url: PUBLISHED, catalog: false, published: true };
  let modules: ModuleRecord[] = [];
  load(catalog, join(fixtures, 'catalog'), modules);
  load(user, join(fixtures, 'user'), modules);
  load(published, join(fixtures, 'user'), modules);
  return survey({
    realms: [catalog, user, published],
    modules,
    prefixes: new Map([['@cardstack/catalog/', CATALOG]]),
    serializers: readSerializerRegistry(),
    rows,
  });
}

test('each definition carries the forms it uses, and only definitions count', () => {
  let { definitions } = run();
  let found = Object.fromEntries(
    definitions
      .filter((d) => !d.module.realm.published)
      .map((d) => [
        d.id.replace(/^https:\/\/[^/]+\/[^/]+\//, ''),
        Object.fromEntries(d.findings),
      ]),
  );
  assert.deepEqual(found, {
    // catalog
    'fields/policy#PolicyField': { 'realm-primitive': ['policy-predicate'] },
    'cards/ticket#TicketStatus': { 'catalog-factory': ['statusField'] },
    'cards/ticket#Ticket': {},
    // user: serialization hooks, matched by import or by symbol name
    'serializer-override#Money': {
      'serializer-override': ['serialize', 'queryableValue'],
    },
    'serializer-override#Legacy': { 'serializer-override': ['deserialize'] },
    'primitives#Rating': { 'realm-primitive': ['number'] },
    'primitives#Bare': { 'realm-primitive': ['no serializer'] },
    'primitives#Computed': { 'non-literal-serializer': ['Identifier'] },
    'primitives#Stars': { 'unknown-serializer': ['stars'] },
    // icons: template literals, aliases of them and platform icons are read
    'icons#LocalIconCard': {},
    'icons#AliasedIconCard': {},
    'icons#InlineIconCard': {},
    'icons#PlatformIconCard': {},
    'icons#ImportedIconCard': {},
    'icons#ComputedIconCard': {
      'non-literal-icon': ['ElementAccessExpression'],
    },
    'icons#ComponentIconCard': { 'icon-render-job': ['a class'] },
    'icons#NpmIconCard': { 'icon-render-job': ['npm package'] },
    // factories: an exported enumField is read; notADefinition isn't one
    'factories#Made': { 'class-factory': ['makeCard'] },
    'factories#Kind': {},
    'factories#LocalKind': { 'unexported-enum-field': ['enumField'] },
    'factories#UsesKinds': {},
    'factories#LaterKind': {},
    'factories#Renamed': {},
    'factories#InlineEnum': {
      'non-literal-extends': ['enumField call'],
    },
    'cards/status-sub#LocalStatus': { 'catalog-factory': ['statusField'] },
    'cards/status-sub#SubStatus': {},
    'cards/status-sub#InlineStatus': { 'catalog-factory': ['statusField'] },
    'cards/status-sub#UsesSub': {},
    'extends#WithMixin': { mixin: ['Timestamped'] },
    'extends#Conditional': {
      'non-literal-extends': ['ConditionalExpression'],
    },
    'extends#Namespaced': {},
    'extends#Cast': {},
    'extends#ChildOfMixin': {},
    'fields#Fields': {
      'field-initializer': ['call to withDefault (local)'],
    },
    'fields#LinksToMade': {},
    'fields#SearchesMade': {},
    'fields#QuotedSearch': {},
    'fields#FromRoot': {},
    // a command extending Command and a component aren't definitions
    'non-realm#Holder': { 'non-realm-definition': ['some-npm-package'] },
    'lookalike#Lookalike': {},
    // ADR 066 §1.6 and §1.7 forms
    'forms#Options': {
      'non-literal-display-name': ['Identifier'],
      'options-not-literal': ['spread', 'Identifier'],
      'unknown-option': ['size'],
      'non-literal-option': ['query'],
    },
    // read as a definition private to the module, named for its field
    'forms#Options.inlineEnum': { 'inline-enum-field': ['enumField'] },
    'forms#Operations': {
      'operation-form': [
        'call to journal',
        'spread',
        'Identifier',
        'ObjectLiteralExpression',
      ],
    },
    'forms#EmptyName': {},
    'forms#Getter': { 'non-literal-display-name': ['GetAccessor'] },
    'forms#Named': { 'non-literal-display-name': ['PropertyAssignment'] },
    'forms#Spread': { 'non-literal-display-name': ['SpreadAssignment'] },
    'forms#Literal': {},
    'forms#Expressed': { 'class-factory': ['class expression'] },
    'forms#FromAlias': { 'non-literal-extends': ['alias binding'] },
    'forms#FromDestructured': {
      'non-literal-extends': ['destructured binding'],
    },
    'forms#Passed': {},
    'forms#Wrapped': { 'platform-name-not-static': ['contains'] },
    'module-level#Tainted': {
      'field-initializer': ['Identifier'],
      'platform-name-not-static': ['contains (module level)'],
    },
  });
  let copies = definitions
    .filter((d) => d.catalogCopy && !d.module.realm.published)
    .map((d) => d.cls.local);
  assert.deepEqual(copies.sort(), ['Ticket', 'TicketStatus']);
});

test('rows count once per category they reach, through parents, contained fields and searchable links', () => {
  let rows: RowGroup[] = [
    // reaches LocalKind through a contained field: read, so not rejected
    {
      realmUrl: USER,
      types: [`${USER}factories/UsesKinds`, '@cardstack/base/card-api/CardDef'],
      count: 5,
    },
    // a prefix-form key, in another realm, reaching the catalog's factory
    {
      realmUrl: 'https://realm.test/other/',
      types: ['@cardstack/catalog/cards/ticket/Ticket'],
      count: 7,
    },
    // the user realm's copy: the same form, but not through the catalog
    { realmUrl: USER, types: [`${USER}cards/ticket/Ticket`], count: 2 },
    // reaches WithMixin twice, through its types and through its parent
    {
      realmUrl: USER,
      types: [`${USER}extends/ChildOfMixin`, `${USER}extends/WithMixin`],
      count: 3,
    },
    // a link nothing searches is not part of the closure
    { realmUrl: USER, types: [`${USER}fields/LinksToMade`], count: 11 },
    { realmUrl: USER, types: [`${USER}fields/SearchesMade`], count: 13 },
    { realmUrl: USER, types: [`${USER}fields/QuotedSearch`], count: 31 },
    // a factory subclass with no fields of its own, contained by a card
    { realmUrl: USER, types: [`${USER}cards/status-sub/UsesSub`], count: 29 },
    // a published realm's rows count; its definitions don't
    { realmUrl: PUBLISHED, types: [`${PUBLISHED}primitives/Stars`], count: 37 },
    { realmUrl: USER, types: [`${USER}gone/Gone`], count: 17 },
    { realmUrl: USER, types: [`${USER}fields/Fields`], count: 19 },
    // allowed: counted, but not as rejected
    { realmUrl: USER, types: [`${USER}primitives/Rating`], count: 23 },
  ];
  let { report } = run(rows);
  assert.equal(report.rowsTotal, 197);
  assert.equal(report.rowsMatched, 180);
  assert.equal(report.rowsRejected, 7 + 2 + 3 + 13 + 31 + 29 + 19 + 37);
  let by = Object.fromEntries(report.categories.map((c) => [c.category, c]));
  assert.equal(by['unexported-enum-field'].rows, 5);
  assert.equal(by['unexported-enum-field'].rejecting, false);
  assert.equal(by['catalog-factory'].rows, 7 + 2 + 29);
  assert.equal(by['catalog-factory'].realmsWithRows, 2);
  assert.equal(by['catalog-factory'].catalogRows, 7);
  assert.equal(by['catalog-factory'].definitions, 4);
  assert.equal(by['catalog-factory'].catalogDefinitions, 1);
  assert.equal(by['catalog-factory'].catalogCopyDefinitions, 1);
  assert.deepEqual(by['catalog-factory'].topCatalog, [
    { definition: 'cards/ticket TicketStatus', rows: 7 },
  ]);
  assert.equal(by.mixin.rows, 3);
  assert.equal(by['class-factory'].rows, 13 + 31);
  assert.equal(by['unknown-serializer'].definitions, 1);
  assert.equal(by['unknown-serializer'].rows, 37);
  assert.equal(report.realms, 2);
  assert.equal(report.publishedRealms, 1);
  assert.equal(by['field-initializer'].rows, 19);
  assert.equal(by['realm-primitive'].rows, 23);
  assert.equal(by['realm-primitive'].rejecting, false);
  assert.equal(by['serializer-override'].rows, 0);
});

test('psql output is read only between the sanity row and the completion marker', async () => {
  let dir = mkdtempSync(join(tmpdir(), 'count-js-definitions-'));
  let file = join(dir, 'rows.txt');
  let read = (text: string) => {
    writeFileSync(file, text);
    return readCopyRows(file, 'rows');
  };
  try {
    assert.deepEqual(
      await read(
        'claude_readonly_user|t\nhttps://r/\ta\\tb\\\\c\t\\N\ncount:complete\n',
      ),
      [['https://r/', 'a\tb\\c', null]],
    );
    await assert.rejects(
      read('claude_readonly_user|t\nhttps://r/\tx\n'),
      /didn't finish/,
    );
    await assert.rejects(
      read('claude_readonly_user|t\ncount:complete\nhttps://r/\tx\n'),
      /after the completion marker/,
    );
    await assert.rejects(read('someone_else|t\ncount:complete\n'), /sanity/);
    await assert.rejects(read(''), /did psql fail/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
