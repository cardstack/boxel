import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, readdirSync } from 'fs';
import {
  baseRealmRRI,
  rri,
  trimExecutableExtension,
  type Definition,
  type ErrorEntry,
  type ModuleDefinitionResult,
} from '@cardstack/runtime-common';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  RejectReason,
  ResolvedDefinition,
  ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import type { PgAdapter } from '@cardstack/postgres';
import { setupPermissionedRealmCached } from './helpers/index.ts';

const packages = fileURLToPath(new URL('../..', import.meta.url));
// Realms whose authored source is in this repository.
const REPO_REALMS = {
  '@cardstack/base/': join(packages, 'base'),
  '@cardstack/pretui/': join(packages, 'pretui'),
};

const repoModules = new Map<string, Promise<ModuleIR | 'missing'>>();

function repoModule(identifier: string): Promise<ModuleIR | 'missing'> {
  let pending = repoModules.get(identifier);
  if (!pending) {
    pending = (async () => {
      for (let [prefix, dir] of Object.entries(REPO_REALMS)) {
        for (let extension of ['.gts', '.ts']) {
          let path = join(dir, identifier.slice(prefix.length) + extension);
          if (identifier.startsWith(prefix) && existsSync(path)) {
            return await parseModuleIR(
              identifier + extension,
              readFileSync(path, 'utf8'),
            );
          }
        }
      }
      return 'missing' as const;
    })();
    repoModules.set(identifier, pending);
  }
  return pending;
}

const lowerOperations =
  lowerOperationDeclarations as ResolverContext['lowerOperations'];

// The resolver's view of a realm holding `files`, beside the base realm.
function contextFor(
  realmURL: string,
  files: Record<string, string>,
): ResolverContext {
  return {
    async lookupModuleIR(identifier) {
      if (identifier.startsWith(realmURL)) {
        let file = Object.keys(files).find(
          (name) => trimExecutableExtension(realmURL + name) === identifier,
        );
        return file
          ? await parseModuleIR(realmURL + file, files[file])
          : 'missing';
      }
      return identifier.startsWith('@cardstack/')
        ? await repoModule(identifier)
        : 'non-realm';
    },
    lowerOperations,
  };
}

async function resolveFile(
  realmURL: string,
  files: Record<string, string>,
  file: string,
) {
  return await resolveModuleDefinitions(
    await parseModuleIR(realmURL + file, files[file]),
    contextFor(realmURL, files),
  );
}

const REALM = 'https://realm.test/r/';

async function resolveAll(files: Record<string, string>, file: string) {
  let result = await resolveFile(REALM, files, file);
  if ('error' in result) {
    throw new Error(result.error.message);
  }
  return result.definitions;
}

async function resolveOne(
  files: Record<string, string>,
  file: string,
  name: string,
): Promise<ResolvedDefinition> {
  let entry = (await resolveAll(files, file))[name];
  if (!entry || 'error' in entry) {
    throw new Error(`no definition for ${name}: ${JSON.stringify(entry)}`);
  }
  return entry.definition;
}

function fieldOf(definition: Definition, name: string) {
  return definition.fieldDefs[definition.fields[name]];
}

function reasonsOf({ translation }: ResolvedDefinition): RejectReason[] {
  return translation.status === 'rejected' ? translation.reasons : [];
}

// The source a reason points at.
function textAt(source: string, { span }: RejectReason): string {
  return source.slice(span!.start, span!.end);
}

const CARD_API = `import { BaseDef, CardDef, FieldDef, field, contains, containsMany, linksTo, linksToMany, StringField, primitive } from '@cardstack/base/card-api';`;
const cardDefRef = { module: '@cardstack/base/card-api', name: 'CardDef' };
const fieldDefRef = { module: '@cardstack/base/card-api', name: 'FieldDef' };
const stringRef = { module: '@cardstack/base/card-api', name: 'StringField' };

// A realm using every form the resolver reads, compared with what a tab builds.
const FIXTURE: Record<string, string> = {
  'person.gts': `
${CARD_API}
import NumberField from '@cardstack/base/number';
import { Pet } from './pet';

export class Person extends CardDef {
  static displayName = 'Person';
  @field firstName = contains(StringField);
  @field nickNames = containsMany(StringField);
  @field age = contains(NumberField);
  @field pet = linksTo(() => Pet, { searchable: 'name' });
  @field friends = linksToMany(() => Person, { searchable: ['pet', 'firstName'] });
}
`,
  // Imports person.gts, which imports it.
  'pet.gts': `
${CARD_API}
import { Person } from './person';

export class Pet extends CardDef {
  static displayName = 'Pet';
  @field name = contains(StringField);
  @field owner = linksTo(() => Person, { searchable: true });
}
`,
  'employee.gts': `
${CARD_API}
import * as people from './person';
import DateField from '@cardstack/base/date';
import NumberField from '@cardstack/base/number';

export class Employee extends people.Person {
  @field startDate = contains(DateField);
  @field firstName = contains(NumberField);
}
export class Manager extends Employee {
  static displayName = 'Manager';
  @field reports = linksToMany(Employee);
}
`,
  'aliases.gts': `
${CARD_API}
import { Employee } from './employee';

class Internal extends CardDef {
  static displayName = 'Internal';
  @field code = contains(StringField);
}
class Hidden extends Internal {
  @field secret = contains(StringField);
}
export class Visible extends Hidden {
  @field shown = contains(StringField);
}
export default class extends CardDef {
  @field label = contains(StringField);
}
export { Internal as Renamed, Internal as Second };
export { Employee as Worker };
export { Person } from './person';
export * from './pet';
export function helper() {}
`,
  'private-types.gts': `
${CARD_API}
import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';
import { Component } from '@cardstack/base/card-api';

class Point extends FieldDef {
  @field x = contains(StringField);
}
const Level = enumField(StringField, { displayName: 'Level', options: ['low', 'high'] });
export const Status = markDefinition(enumField(StringField, { options: ['open'] }));

export class Shape extends CardDef {
  static displayName = 'Shape';
  @field start = contains(Point);
  @field end = contains(Point);
  @field corners = containsMany(Point);
  @field level = contains(Level);
  @field status = contains(Status);
  @field tone = contains(enumField(StringField, { options: ['a'] }));
}
export class Square extends Shape {
  @field side = contains(StringField);
}
export class Badge extends Component<typeof Shape> {
  <template>badge</template>
}
`,
  'primitives.gts': `
${CARD_API}
import { fieldSerializer } from '@cardstack/runtime-common';

export class DayField extends FieldDef {
  static displayName = 'Day';
  static [primitive]: string;
  static [fieldSerializer] = 'date' as const;
}
export class DueDayField extends DayField {}
export class RawField extends FieldDef {
  static [primitive]: string;
}
export class Task extends CardDef {
  @field day = contains(DayField);
  @field due = contains(DueDayField);
  @field raw = contains(RawField);
}
`,
  'queries.gts': `
${CARD_API}
import { FileDef } from '@cardstack/base/file-api';
import { Pet } from './pet';

export class Kennel extends CardDef {
  @field ownerName = contains(StringField);
  @field pets = linksToMany(() => Pet, {
    query: { filter: { eq: { name: '$this.ownerName' } }, page: { size: 3 } },
  });
  @field first = linksTo(() => Pet, {
    query: { filter: { eq: { name: '$this.ownerName' } } },
    eager: false,
  });
}
export class Notes extends FileDef {
  static displayName = 'Notes';
  @field topic = contains(StringField);
}
export class Plain extends BaseDef {
  @field value = contains(StringField);
}
`,
  'operations.gts': `
${CARD_API}
import { operation, params, linkTo, actor, type OperationDeclaration } from '@cardstack/base/operations';
import { Person } from './person';

export class CommentField extends FieldDef {
  @field body = contains(StringField);
  @field author = linksTo(() => Person);
}
export class Ticket extends CardDef {
  @field state = contains(StringField);
  @field comments = containsMany(CommentField);

  @operation static close = {
    base: 'transform',
    set: { state: 'closed' },
  } satisfies OperationDeclaration;

  @operation static addComment = {
    base: 'transform',
    params: { body: StringField, author: linkTo(() => Person) },
    append: { to: 'comments', value: { body: params('body'), author: params('author') } },
  } satisfies OperationDeclaration;

  @operation static mine = {
    base: 'query',
    query: { filter: { on: () => Ticket, eq: { state: actor() } } },
  } satisfies OperationDeclaration;

  @operation static broken = {
    base: 'transform',
    set: { nothing: 'here' },
  } satisfies OperationDeclaration;
}
export class Bug extends Ticket {
  @field severity = contains(StringField);

  @operation static close: OperationDeclaration = {
    base: 'transform',
    set: { state: 'fixed', severity: 'none' },
  };
}
`,
};

module(basename(import.meta.filename), function () {
  module('resolveModuleDefinitions', function () {
    test('flattens inheritance across modules, through a namespace import', async function (assert) {
      let manager = await resolveOne(FIXTURE, 'employee.gts', 'Manager');
      assert.deepEqual(manager.extends, [
        { module: `${REALM}employee`, name: 'Employee' },
        { module: `${REALM}person`, name: 'Person' },
        cardDefRef,
      ] as any);
      assert.strictEqual(manager.type, 'card-def');
      assert.strictEqual(manager.route, 'browser');
      assert.deepEqual(manager.translation, { status: 'authored' });
      assert.deepEqual(
        fieldOf(manager, 'firstName').fieldOrCard as any,
        { module: '@cardstack/base/number', name: 'default' },
        'the nearest declaration of a field wins',
      );
      assert.deepEqual(fieldOf(manager, 'reports').fieldOrCard as any, {
        module: `${REALM}employee`,
        name: 'Employee',
      });
      assert.true(
        fieldOf(manager, 'cardTitle').isComputed,
        "CardDef's computed fields are computed and don't reject it",
      );
      let employee = await resolveOne(FIXTURE, 'employee.gts', 'Employee');
      assert.strictEqual(employee.displayName, 'Person', 'inherited');
    });

    test('names each export by the class it leads to', async function (assert) {
      let definitions = await resolveAll(FIXTURE, 'aliases.gts');
      let named = Object.fromEntries(
        Object.entries(definitions).map(([exported, entry]) => {
          if ('error' in entry) {
            throw new Error(entry.error.message);
          }
          let { module, name } = entry.definition.codeRef as any;
          return [exported, `${module.slice(REALM.length)}/${name}`];
        }),
      );
      assert.deepEqual(
        named,
        {
          Visible: 'aliases/Visible',
          default: 'aliases/default',
          Renamed: 'aliases/Renamed',
          Second: 'aliases/Renamed',
          Worker: 'employee/Employee',
          Person: 'person/Person',
          Pet: 'pet/Pet',
        },
        'functions and unexported classes have no entry',
      );
      let visible = await resolveOne(FIXTURE, 'aliases.gts', 'Visible');
      let self = { module: `${REALM}aliases`, name: 'Visible' };
      assert.deepEqual(
        visible.extends,
        [
          { type: 'ancestorOf', card: self },
          { module: `${REALM}aliases`, name: 'Renamed' },
          cardDefRef,
        ] as any,
        'an unexported parent is named as an ancestor',
      );
    });

    test('resolves private field types and enumField', async function (assert) {
      let definitions = await resolveAll(FIXTURE, 'private-types.gts');
      assert.deepEqual(
        Object.keys(definitions).sort(),
        ['Shape', 'Square', 'Status'],
        'a component is not a definition',
      );
      let shape = await resolveOne(FIXTURE, 'private-types.gts', 'Shape');
      let card = { module: `${REALM}private-types`, name: 'Shape' };
      let level = fieldOf(shape, 'level');
      assert.deepEqual(level.fieldOrCard as any, {
        type: 'fieldOf',
        field: 'level',
        card,
      });
      assert.true(level.isPrimitive, "enumField has its base's primitive");
      assert.deepEqual(fieldOf(shape, 'tone').fieldOrCard as any, {
        type: 'fieldOf',
        field: 'tone',
        card,
      });
      assert.deepEqual(fieldOf(shape, 'status').fieldOrCard as any, {
        module: `${REALM}private-types`,
        name: 'Status',
      });
      assert.false(fieldOf(shape, 'start').isPrimitive);
      assert.deepEqual(shape.translation, { status: 'authored' });
      let status = await resolveOne(FIXTURE, 'private-types.gts', 'Status');
      assert.deepEqual(status.extends, [stringRef, fieldDefRef] as any);
    });

    test('reports what is wrong inside a private field type on the definition that uses it', async function (assert) {
      let source = `
${CARD_API}
class Inner extends FieldDef {
  @field total = contains(StringField, { computeVia: function () { return 'x'; } });
}
class Outer extends FieldDef {
  @field inner = contains(Inner);
  @field again = contains(Outer);
}
export class Card extends CardDef {
  @field outer = contains(Outer);
}
`;
      let card = await resolveOne({ 'a.gts': source }, 'a.gts', 'Card');
      let reasons = reasonsOf(card);
      assert.deepEqual(
        reasons.map(({ code, field, at }) => ({ code, field, at })),
        [
          {
            code: 'js-compute',
            field: 'outer',
            at: {
              type: 'fieldOf',
              field: 'inner',
              card: {
                type: 'fieldOf',
                field: 'outer',
                card: { module: `${REALM}a`, name: 'Card' },
              },
            },
          },
        ] as any,
      );
      assert.true(textAt(source, reasons[0]).startsWith('function ()'));
    });

    test('rejects a definition that reaches outside the realms', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import { Thing } from 'some-package';
import { Remote } from 'https://cdn.example/remote.js';
import Component from '@glimmer/component';
export class Extends extends Thing {
  @field name = contains(StringField);
}
export class Uses extends CardDef {
  @field name = contains(StringField);
  @field thing = contains(Thing);
  @field remote = linksTo(Remote);
}
export class Inherits extends Uses {}
export class Widget extends Component {}
`,
      };
      let definitions = await resolveAll(files, 'a.gts');
      assert.deepEqual(Object.keys(definitions), [
        'Extends',
        'Uses',
        'Inherits',
      ]);
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Extends')).map(
          ({ code, field, at }) => ({ code, field, at }),
        ),
        [{ code: 'non-realm-definition', field: undefined, at: undefined }],
      );
      let uses = await resolveOne(files, 'a.gts', 'Uses');
      assert.deepEqual(
        reasonsOf(uses).map(({ code, field }) => [code, field]),
        [
          ['non-realm-definition', 'thing'],
          ['non-realm-definition', 'remote'],
        ],
      );
      assert.true('name' in uses.fields, 'still built as far as it goes');
      assert.false('thing' in uses.fields);
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Inherits')).map(
          ({ field, at }) => [field, at],
        ),
        [
          ['thing', { module: `${REALM}a`, name: 'Uses' }],
          ['remote', { module: `${REALM}a`, name: 'Uses' }],
        ] as any,
      );
    });

    test('takes serializer names from the registry', async function (assert) {
      let task = await resolveOne(FIXTURE, 'primitives.gts', 'Task');
      assert.strictEqual(fieldOf(task, 'day').serializerName, 'date');
      assert.strictEqual(
        fieldOf(task, 'due').serializerName,
        'date',
        'inherited',
      );
      assert.true(fieldOf(task, 'raw').isPrimitive);
      assert.strictEqual(fieldOf(task, 'raw').serializerName, undefined);
      assert.deepEqual(task.translation, { status: 'authored' });

      let files = {
        'a.gts': `
${CARD_API}
import { fieldSerializer } from '@cardstack/runtime-common';
export class Odd extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = 'toString';
}
export class SubOdd extends Odd {}
export class Card extends CardDef {
  @field odd = contains(SubOdd);
}
`,
      };
      let odd = { module: `${REALM}a`, name: 'Odd' };
      let strip = ({ code, field, at }: RejectReason) => ({ code, field, at });
      let code = 'unknown-serializer';
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Odd')).map(strip),
        [{ code, field: undefined, at: undefined }] as any,
      );
      let card = await resolveOne(files, 'a.gts', 'Card');
      assert.deepEqual(reasonsOf(card).map(strip), [
        { code, field: 'odd', at: odd },
      ] as any);
      assert.strictEqual(fieldOf(card, 'odd').serializerName, undefined);
    });

    test('rejects for the unread markers a definition reaches, and no others', async function (assert) {
      let source = `
${CARD_API}
import { Mixin } from './mixin';
export class Parent extends CardDef {
  static displayName = ['Par', 'ent'].join('');
  @field total = contains(StringField, { computeVia: () => 'x' });
  @field name = contains(StringField, { computeVia: () => 'y' });
}
export class Child extends Parent {
  static displayName = 'Child';
  @field name = contains(StringField);
}
export class Mixed extends Mixin(CardDef) {
  @field own = contains(StringField);
}
export class Clean extends CardDef {
  @field parent = linksTo(() => Parent);
}
`;
      let files = { 'a.gts': source, 'mixin.ts': `export function Mixin() {}` };
      let parent = reasonsOf(await resolveOne(files, 'a.gts', 'Parent'));
      assert.deepEqual(
        parent.map(({ code, field }) => [code, field]),
        [
          ['non-literal-display-name', undefined],
          ['js-compute', 'total'],
          ['js-compute', 'name'],
        ],
      );
      let child = await resolveOne(files, 'a.gts', 'Child');
      assert.deepEqual(
        reasonsOf(child).map(({ code, field, at }) => [code, field, at]),
        [['js-compute', 'total', { module: rri(`${REALM}a`), name: 'Parent' }]],
        'what the child declares again is out of reach',
      );
      assert.true(fieldOf(child, 'total').isComputed);
      let mixed = await resolveOne(files, 'a.gts', 'Mixed');
      assert.deepEqual(
        reasonsOf(mixed).map(({ code }) => code),
        ['non-literal-extends'],
      );
      assert.true('own' in mixed.fields);
      let clean = await resolveOne(files, 'a.gts', 'Clean');
      assert.deepEqual(
        clean.translation,
        { status: 'authored' },
        "an exported type's own reasons stay on its own entry",
      );
    });

    test('gives an error for what cannot be built, and still builds the rest', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import { Gone } from './gone';
import { Bad } from './bad';
import { Nope } from './good';
export class A extends Gone {}
export class B extends CardDef { @field bad = contains(Bad); }
export class C extends CardDef { @field nope = contains(Nope); }
export class D extends CardDef { @field name = contains(StringField); }
export class E extends F {}
export class F extends E {}
`,
        'bad.gts': `export class Bad extends {`,
        'good.gts': `export const x = 1;`,
        'star.gts': `export * from './gone';`,
      };
      let definitions = await resolveAll(files, 'a.gts');
      let moduleAtFault = (name: string) => {
        let entry = definitions[name];
        return 'error' in entry
          ? entry.error.module.slice(REALM.length)
          : undefined;
      };
      assert.strictEqual(moduleAtFault('A'), 'gone');
      assert.strictEqual(moduleAtFault('B'), 'bad');
      assert.strictEqual(moduleAtFault('C'), 'good');
      assert.strictEqual(moduleAtFault('D'), undefined);
      assert.strictEqual(moduleAtFault('E'), 'a', 'classes in a cycle');
      assert.true('error' in (await resolveFile(REALM, files, 'bad.gts')));
      assert.true('error' in (await resolveFile(REALM, files, 'star.gts')));
    });

    test('lowers operations even when an author writes a $def key', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import { operation } from '@cardstack/base/operations';
export class Card extends CardDef {
  @field name = contains(StringField);
  @operation static odd = { base: 'transform', set: { name: { $def: 'x' } } };
}
`,
      };
      let card = await resolveOne(files, 'a.gts', 'Card');
      assert.deepEqual(Object.keys(card.operations!), ['odd']);
    });

    // Realm definitions are built on the base realm's, which are read with
    // the same parser. A base module that hides part of a definition from it
    // would reject every definition that reaches it.
    test('reads every base realm definition in full', async function (assert) {
      let dir = REPO_REALMS['@cardstack/base/'];
      let problems: unknown[] = [];
      let count = 0;
      for (let file of readdirSync(dir)) {
        if (!/\.g?ts$/.test(file) || file.endsWith('.d.ts')) {
          continue;
        }
        let ir = await repoModule(baseRealmRRI + trimExecutableExtension(file));
        let result = await resolveModuleDefinitions(
          ir as ModuleIR,
          contextFor(REALM, {}),
        );
        if ('error' in result) {
          problems.push(result.error);
          continue;
        }
        for (let [name, entry] of Object.entries(result.definitions)) {
          count++;
          let problem =
            'error' in entry ? entry.error : reasonsOf(entry.definition)[0];
          if (problem) {
            problems.push({ file, name, problem });
          }
        }
      }
      assert.deepEqual(problems, []);
      assert.true(count > 100, `${count} definitions`);
    });
  });

  module('parity with the definitions a tab builds', function (hooks) {
    let realmURL = 'http://127.0.0.1:4462/definition-resolver/';
    let dbAdapter: PgAdapter;

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(realmURL),
      permissions: { '*': ['read'] },
      fileSystem: FIXTURE,
      onRealmSetup(args) {
        dbAdapter = args.dbAdapter;
      },
    });

    test('every definition in a fixture realm', async function (assert) {
      let rows = (await dbAdapter.execute(
        `SELECT url, definitions, error_doc FROM modules WHERE url LIKE $1 AND builder = 'tab'`,
        { bind: [`${realmURL}%`] },
      )) as unknown as {
        url: string;
        definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
        error_doc: unknown;
      }[];
      assert.deepEqual(
        rows.map(({ url }) => url.slice(realmURL.length)).sort(),
        Object.keys(FIXTURE).sort(),
        'a tab built every module',
      );
      for (let { url, definitions, error_doc } of rows) {
        let file = url.slice(realmURL.length);
        assert.strictEqual(error_doc, null, `${file} has no error`);
        let tab = Object.fromEntries(
          Object.entries(definitions).map(([key, entry]) => [
            key.slice(key.lastIndexOf('/') + 1),
            entry.type === 'definition' ? entry.definition : entry,
          ]),
        );
        let resolved = await resolveFile(realmURL, FIXTURE, file);
        if ('error' in resolved) {
          throw new Error(resolved.error.message);
        }
        let node = Object.fromEntries(
          Object.entries(resolved.definitions).map(([name, entry]) => {
            if ('error' in entry) {
              return [name, entry];
            }
            let {
              extends: _extends,
              route: _route,
              translation: _translation,
              ...definition
            } = entry.definition;
            return [name, definition];
          }),
        );
        assert.deepEqual(JSON.parse(JSON.stringify(node)), tab, file);
      }
    });
  });
});
