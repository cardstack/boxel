// node --test scripts/count-js-definitions/survey.test.mts
//
// The fixtures are two small realms: a catalog with a factory, a realm
// primitive and a card built with the factory, and a user realm with one
// module per category (plus forms that must not count), including a
// byte-for-byte copy of the catalog card.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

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
const fixtures = join(import.meta.dirname, 'tests', 'fixtures');

function load(realm: Realm, dir: string, out: ModuleRecord[]) {
  for (let name of readdirSync(dir)) {
    let path = join(dir, name);
    if (statSync(path).isDirectory()) {
      load(realm, path, out);
    } else {
      let rel = relative(
        join(fixtures, realm.catalog ? 'catalog' : 'user'),
        path,
      );
      out.push(
        moduleRecord(realm.url + rel, realm, readFileSync(path, 'utf8')),
      );
    }
  }
}

function run(rows: RowGroup[] = []) {
  let catalog = { url: CATALOG, catalog: true };
  let user = { url: USER, catalog: false };
  let modules: ModuleRecord[] = [];
  load(catalog, join(fixtures, 'catalog'), modules);
  load(user, join(fixtures, 'user'), modules);
  return survey({
    realms: [catalog, user],
    modules,
    prefixes: new Map([['@cardstack/catalog/', CATALOG]]),
    serializers: readSerializerRegistry(),
    rows,
  });
}

test('each definition carries the forms it uses, and only definitions count', () => {
  let { definitions } = run();
  let found = Object.fromEntries(
    definitions.map((d) => [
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
    // a command extending Command isn't a definition
    'non-realm#Holder': { 'non-realm-definition': ['some-npm-package'] },
    'lookalike#Lookalike': {},
  });
  let copies = definitions.filter((d) => d.catalogCopy).map((d) => d.cls.local);
  assert.deepEqual(copies.sort(), ['Ticket', 'TicketStatus']);
});

test('rows count once per category they reach, through parents, contained fields and searchable links', () => {
  let rows: RowGroup[] = [
    // reaches LocalKind through a contained field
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
    { realmUrl: USER, types: [`${USER}gone/Gone`], count: 17 },
    { realmUrl: USER, types: [`${USER}fields/Fields`], count: 19 },
    // allowed: counted, but not as rejected
    { realmUrl: USER, types: [`${USER}primitives/Rating`], count: 23 },
  ];
  let { report } = run(rows);
  assert.equal(report.rowsTotal, 100);
  assert.equal(report.rowsMatched, 83);
  assert.equal(report.rowsRejected, 5 + 7 + 2 + 3 + 13 + 19);
  let by = Object.fromEntries(report.categories.map((c) => [c.category, c]));
  assert.equal(by['unexported-enum-field'].rows, 5);
  assert.equal(by['catalog-factory'].rows, 9);
  assert.equal(by['catalog-factory'].realmsWithRows, 2);
  assert.equal(by['catalog-factory'].catalogRows, 7);
  assert.equal(by['catalog-factory'].definitions, 2);
  assert.equal(by['catalog-factory'].catalogDefinitions, 1);
  assert.equal(by['catalog-factory'].catalogCopyDefinitions, 1);
  assert.deepEqual(by['catalog-factory'].topCatalog, [
    { definition: 'cards/ticket TicketStatus', rows: 7 },
  ]);
  assert.equal(by.mixin.rows, 3);
  assert.equal(by['class-factory'].rows, 13);
  assert.equal(by['field-initializer'].rows, 19);
  assert.equal(by['realm-primitive'].rows, 23);
  assert.equal(by['realm-primitive'].rejecting, false);
  assert.equal(by['serializer-override'].rows, 0);
});
