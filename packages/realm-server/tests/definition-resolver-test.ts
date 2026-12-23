import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { JSDOM } from 'jsdom';
import {
  baseRealmRRI,
  rri,
  trimExecutableExtension,
  type CodeRef,
  type Definition,
  type ErrorEntry,
  type ModuleDefinitionResult,
} from '@cardstack/runtime-common';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  PlatformIconSpecifier,
  RejectReason,
  ResolvedDefinition,
  ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import type { PgAdapter } from '@cardstack/postgres';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { setupPermissionedRealmCached } from './helpers/index.ts';

const packages = fileURLToPath(new URL('../..', import.meta.url));
// Realms whose authored source is in this repository.
const REPO_REALMS = {
  '@cardstack/base/': join(packages, 'base'),
  '@cardstack/pretui/': join(packages, 'pretui'),
};

// Every module under `dir`, relative to it. A recursive `readdirSync` would
// follow the symlinks in `node_modules` without end.
function sourceFiles(dir: string, under = ''): string[] {
  return readdirSync(join(dir, under), { withFileTypes: true }).flatMap(
    (entry) => {
      let path = `${under}${entry.name}`;
      if (entry.isDirectory()) {
        return entry.name === 'node_modules'
          ? []
          : sourceFiles(dir, `${path}/`);
      }
      return /\.g?ts$/.test(path) && !path.endsWith('.d.ts') ? [path] : [];
    },
  );
}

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
    lookupIconModuleIR: lookupPlatformIconModuleIR,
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
  return source.slice(span.start, span.end);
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
class Address extends FieldDef {
  @field street = contains(StringField);
}
class Note extends CardDef {
  @field text = contains(StringField);
  @field author = linksTo(() => Person);
}
export class Ticket extends CardDef {
  @field state = contains(StringField);
  @field comments = containsMany(CommentField);
  @field address = contains(Address);
  @field note = linksTo(Note);

  @operation static move = {
    base: 'transform',
    set: { 'address.street': 'Main' },
  } satisfies OperationDeclaration;

  @operation static addNote = {
    base: 'create',
    of: () => Note,
    fill: { text: 'Hello' },
  } satisfies OperationDeclaration;

  @operation static addMisspelledNote = {
    base: 'create',
    of: () => Note,
    fill: { txt: 'Hello' },
  } satisfies OperationDeclaration;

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

// Every kind of icon a card type can have, with an instance of each type, so
// that a tab draws them.
const ICON_FIXTURE: Record<string, string> = {
  'icons.gts': `
import Palette from '@cardstack/boxel-icons/palette';
const Dot = <template>
  <svg viewBox='0 0 2 2' ...attributes>{{! a dot }}<circle r="1" fill='currentColor' /></svg>
</template>;
export { Palette as Paint };
export default Dot;
`,
  'icon-cards.gts': `
${CARD_API}
import Abacus from '@cardstack/boxel-icons/abacus';
import { BoxelIcon } from '@cardstack/boxel-ui/icons';
import Dot, { Paint } from './icons';

const Own = <template><svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1 1' ...attributes><path d='M0 0h1' /></svg></template>;
const size = 3;
const Dynamic = <template><svg width={{size}}></svg></template>;

export class LocalIcon extends CardDef { static icon = Own; }
export class InheritedIcon extends LocalIcon {}
export class RealmIcon extends CardDef { static icon = Dot; }
export class ReExportedIcon extends CardDef { static icon = Paint; }
export class PlatformIcon extends CardDef { static icon = Abacus; }
export class PlatformIndexIcon extends CardDef { static icon = BoxelIcon; }
export class DefaultIcon extends CardDef {}
export class DynamicIcon extends LocalIcon { static icon = Dynamic; }
`,
  'notes.md': '# Notes',
};
const ICON_CARDS = [
  'LocalIcon',
  'InheritedIcon',
  'RealmIcon',
  'ReExportedIcon',
  'PlatformIcon',
  'PlatformIndexIcon',
  'DefaultIcon',
  'DynamicIcon',
];

// An icon's markup with its attributes in one order, as a browser reads it.
function normalizeIcon(markup: string): string {
  let { body } = new JSDOM(markup).window.document;
  for (let element of body.querySelectorAll('*')) {
    let attributes = [...element.attributes].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    for (let { name } of attributes) {
      element.removeAttribute(name);
    }
    for (let { name, value } of attributes) {
      element.setAttribute(name, value);
    }
  }
  return body.innerHTML.trim();
}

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

    test('rejects every definition of a module that gives a platform function another name', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
const stored = field;
export class Contact extends CardDef {
  @stored email = contains(StringField);
}
`,
        'b.gts': `
${CARD_API}
import { Contact } from './a';
export class Customer extends Contact {}
export class Order extends CardDef {
  @field contact = linksTo(Contact);
}
`,
      };
      let contact = await resolveOne(files, 'a.gts', 'Contact');
      assert.false('email' in contact.fields, 'the parser misses the field');
      let [reason, ...others] = reasonsOf(contact);
      assert.deepEqual(others, []);
      assert.strictEqual(reason.code, 'platform-name-not-static');
      assert.strictEqual(textAt(files['a.gts'], reason), 'field');
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'b.gts', 'Customer')).map(
          ({ code, at }) => [code, at],
        ),
        [
          [
            'platform-name-not-static',
            { module: rri(`${REALM}a`), name: 'Contact' },
          ],
        ],
        'one that inherits from it is missing the field too',
      );
      assert.deepEqual(
        (await resolveOne(files, 'b.gts', 'Order')).translation,
        { status: 'authored' },
        'one that links to it is not',
      );
    });

    test('rejects for a marker over two members until both are declared again', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import enumField from '@cardstack/base/enum';
import { config } from './config';
import Icon from '@cardstack/boxel-icons/flag';
const Tone = enumField(StringField, { ...config });
export class Named extends Tone { static displayName = 'Named'; }
export class Drawn extends Tone { static icon = Icon; }
export class Both extends Tone { static displayName = 'Both'; static icon = Icon; }
`,
        'config.ts': `export const config = {};`,
      };
      let codes = async (name: string) =>
        reasonsOf(await resolveOne(files, 'a.gts', name)).map(
          ({ code }) => code,
        );
      assert.deepEqual(await codes('Named'), ['non-literal-display-name']);
      assert.deepEqual(await codes('Drawn'), ['non-literal-display-name']);
      assert.deepEqual(await codes('Both'), []);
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

    test('checks what an operation creates against a private card type', async function (assert) {
      for (let name of ['Ticket', 'Bug']) {
        let { operations } = await resolveOne(FIXTURE, 'operations.gts', name);
        let { addNote, addMisspelledNote } = operations!;
        assert.deepEqual(addNote.of as any, {
          type: 'fieldOf',
          field: 'note',
          card: { module: `${REALM}operations`, name },
        });
        assert.notOk(addNote.invalid, 'a field the type has is accepted');
        assert.deepEqual(
          addMisspelledNote.issues?.map(({ code, path }) => ({ code, path })),
          [{ code: 'unknown-field', path: 'fill.txt' }],
        );
      }
    });

    test('rejects an operation that uses an imported value', async function (assert) {
      let source = `
${CARD_API}
import { operation, params } from '@cardstack/base/operations';
import { CLOSED } from './constants';
import { Person } from './person';
const LOCAL = 'closed';
export class Ticket extends CardDef {
  @field state = contains(StringField);
  @field owner = linksTo(Person);
  @operation static close = { base: 'transform', set: { state: CLOSED } };
  @operation static closeLocal = { base: 'transform', set: { state: LOCAL } };
  @operation static mine = { base: 'query', query: { filter: { on: Person, eq: { name: params('name') } } } };
}
export class Bug extends Ticket {}
export class Fixed extends Ticket {
  @operation static close = { base: 'transform', set: { state: 'fixed' } };
}
`;
      let files = {
        'a.gts': source,
        'constants.ts': `export const CLOSED = 'closed';`,
        'person.gts': `${CARD_API}
export class Person extends CardDef { @field name = contains(StringField); }`,
      };
      let ticket = await resolveOne(files, 'a.gts', 'Ticket');
      assert.deepEqual(Object.keys(ticket.operations!).sort(), [
        'closeLocal',
        'mine',
      ]);
      let [reason, ...others] = reasonsOf(ticket);
      assert.deepEqual(others, []);
      assert.strictEqual(reason.code, 'operation-form');
      assert.true(textAt(source, reason).includes('static close ='));
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Bug')).map((r) => r.at),
        [{ module: `${REALM}a`, name: 'Ticket' }] as any,
      );
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Fixed')),
        [],
        'what the class declares again is out of reach',
      );
    });

    test('names a class by its own declaration before any other export', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
export { Foo as Bar };
export class Foo extends CardDef {}
export { Main };
export default class Main extends CardDef {}
class Late extends CardDef {}
export { Late as First };
export { Late };
`,
      };
      let definitions = await resolveAll(files, 'a.gts');
      let names = Object.fromEntries(
        Object.entries(definitions).map(([exported, entry]) => [
          exported,
          'error' in entry
            ? entry.error
            : (entry.definition.codeRef as any).name,
        ]),
      );
      assert.deepEqual(names, {
        Bar: 'Foo',
        Foo: 'Foo',
        Main: 'default',
        default: 'default',
        First: 'First',
        Late: 'First',
      });
    });

    test('takes the last of two export * that share a name', async function (assert) {
      let files = {
        'x.gts': `${CARD_API}
export class A extends CardDef {}
export class B extends CardDef {}`,
        'y.gts': `${CARD_API}
export class A extends CardDef {}
export class B extends CardDef {}`,
        'a.gts': `export { B } from './x';
export * from './x';
export * from './y';`,
      };
      for (let [name, file] of [
        ['A', 'y'],
        ['B', 'x'],
      ]) {
        assert.deepEqual(
          (await resolveOne(files, 'a.gts', name)).codeRef as any,
          { module: `${REALM}${file}`, name },
        );
      }
    });

    test('gives a reason the module its span is in', async function (assert) {
      let parent = `
${CARD_API}
class Inner extends FieldDef {
  @field total = contains(StringField, { computeVia: function () { return 'x'; } });
}
export class Parent extends CardDef { @field inner = contains(Inner); }
`;
      let files = {
        'parent.gts': parent,
        'child.gts': `import { Parent } from './parent';
export class Child extends Parent {}`,
      };
      let [reason] = reasonsOf(await resolveOne(files, 'child.gts', 'Child'));
      assert.deepEqual(reason.at as any, {
        type: 'fieldOf',
        field: 'inner',
        card: { module: `${REALM}child`, name: 'Child' },
      });
      assert.strictEqual(reason.module as string, `${REALM}parent`);
      assert.true(textAt(parent, reason).startsWith('function ()'));
    });

    test('tells definitions from other exports when the chain cannot be read', async function (assert) {
      let files = {
        'factory.gts': `${CARD_API}
export const Stamped = Timestamped(CardDef);`,
        'types.ts': `export interface Shape { a: string }`,
        'a.gts': `
${CARD_API}
import Component from '@glimmer/component';
import { Stamped } from './factory';
import { Shape } from './types';
export class Note extends Stamped { static displayName = 'Note'; }
export const Widget = class extends Component {};
export const Inline = class extends CardDef {
  @field name = contains(StringField);
};
export { Shape };
export { Shape as Form } from './types';
`,
      };
      let definitions = await resolveAll(files, 'a.gts');
      assert.deepEqual(Object.keys(definitions), ['Note', 'Inline']);
      for (let name of ['Note', 'Inline']) {
        assert.deepEqual(
          reasonsOf(await resolveOne(files, 'a.gts', name)).map((r) => r.code),
          ['class-factory'],
        );
      }
      let inline = await resolveOne(files, 'a.gts', 'Inline');
      assert.strictEqual(inline.type, 'card-def');
      assert.true('name' in inline.fields);
    });

    test('takes the icon of the nearest class that declares one', async function (assert) {
      let files = {
        'icons.gts': `
import Palette from '@cardstack/boxel-icons/palette';
const Dot = <template><svg viewBox='0 0 2 2' ...attributes><circle r='1' /></svg></template>;
export const Square = <template><svg viewBox='0 0 4 4'><rect width='4' height='4' /></svg></template>;
export { Dot, Palette as Paint };
export default Dot;
export * from '@cardstack/boxel-ui/icons';
`,
        'cards.gts': `
${CARD_API}
import enumField from '@cardstack/base/enum';
import Abacus from '@cardstack/boxel-icons/abacus';
import { BoxelIcon } from '@cardstack/boxel-ui/icons';
import Dot, { AiBw, Paint } from './icons';
import * as icons from './icons';

const Own = <template><svg viewBox='0 0 1 1' ...attributes><path d='M0 0h1' /></svg></template>;

export class Local extends CardDef { static icon = Own; }
export class Inherits extends Local {}
class Private extends CardDef { static icon = Dot; }
export class FromPrivate extends Private {}
export class RealmDefault extends CardDef { static icon = Dot; }
export class RealmNamespace extends Local { static icon = icons.Square; }
export class ReExported extends CardDef { static icon = Paint; }
export class ThroughStar extends CardDef { static icon = AiBw; }
export class Platform extends CardDef { static icon = Abacus; }
export class PlatformIndex extends CardDef { static icon = BoxelIcon; }
export const Level = enumField(StringField, { icon: Dot, options: [] });
export const Plain = enumField(StringField, { options: [] });
export class Bare extends CardDef {}
`,
      };
      let markupOf = async (specifier: PlatformIconSpecifier) => {
        let ir = (await lookupPlatformIconModuleIR(specifier)) as ModuleIR;
        return Object.values(ir.icons)[0];
      };
      let own = `<svg viewBox='0 0 1 1'><path d='M0 0h1' /></svg>`;
      let dot = `<svg viewBox='0 0 2 2'><circle r='1' /></svg>`;
      let square = `<svg viewBox='0 0 4 4'><rect width='4' height='4' /></svg>`;
      let boxelIcons = '@cardstack/boxel-icons/' as const;
      let module = `${REALM}cards`;
      let expected: Record<string, [svg: string, from: unknown]> = {
        Local: [own, { module, name: 'Local' }],
        Inherits: [own, { module, name: 'Local' }],
        FromPrivate: [
          dot,
          { type: 'ancestorOf', card: { module, name: 'FromPrivate' } },
        ],
        RealmDefault: [dot, { module, name: 'RealmDefault' }],
        RealmNamespace: [square, { module, name: 'RealmNamespace' }],
        ReExported: [
          await markupOf(`${boxelIcons}palette`),
          { module, name: 'ReExported' },
        ],
        ThroughStar: [
          await markupOf('@cardstack/boxel-ui/icons/ai-bw'),
          { module, name: 'ThroughStar' },
        ],
        Platform: [
          await markupOf(`${boxelIcons}abacus`),
          { module, name: 'Platform' },
        ],
        PlatformIndex: [
          await markupOf('@cardstack/boxel-ui/icons/boxel-icon'),
          { module, name: 'PlatformIndex' },
        ],
        Level: [dot, { module, name: 'Level' }],
        Plain: [await markupOf(`${boxelIcons}letter-case`), stringRef],
        Bare: [await markupOf(`${boxelIcons}captions`), cardDefRef],
      };
      let definitions = await resolveAll(files, 'cards.gts');
      assert.deepEqual(
        Object.keys(definitions).sort(),
        Object.keys(expected).sort(),
      );
      for (let [name, [svg, from]] of Object.entries(expected)) {
        let { icon } = await resolveOne(files, 'cards.gts', name);
        assert.true(svg.startsWith('<svg'), `${name} expects markup`);
        assert.deepEqual(
          icon,
          { kind: 'literal', svg, from: from as CodeRef },
          name,
        );
      }
    });

    test("stands an ancestor's icon in for one that needs a render", async function (assert) {
      let files = {
        'cards.gts': `
${CARD_API}
import Remote from 'https://cdn.test/icon.js';
import { mixin, Missing } from './mixin';

const Own = <template><svg viewBox='0 0 1 1'></svg></template>;
const Dynamic = <template><svg viewBox={{@box}}></svg></template>;

export class Base extends CardDef { static icon = Own; }
export class Rendered extends Base { static icon = Dynamic; }
export class Twice extends Rendered { static icon = Remote; }
export class Inherits extends Rendered {}
export class Marker extends Base { static icon = pick(); }
export class NotExported extends CardDef { static icon = Missing; }
export class Mixed extends mixin(CardDef) { @field name = contains(StringField); }
export class Root extends BaseDef { static icon = Dynamic; }
export class NoIcon extends BaseDef {}
`,
        'mixin.gts': `export function mixin(Base) { return class extends Base {}; }`,
      };
      let base = {
        svg: `<svg viewBox='0 0 1 1'></svg>`,
        from: { module: rri(`${REALM}cards`), name: 'Base' },
      };
      let { icon: cardDefIcon } = await resolveOne(
        { 'bare.gts': `${CARD_API}\nexport class Bare extends CardDef {}` },
        'bare.gts',
        'Bare',
      );
      if (cardDefIcon?.kind !== 'literal') {
        throw new Error('CardDef has no literal icon');
      }
      let { kind: _kind, ...cardDef } = cardDefIcon;
      for (let [name, fallback] of Object.entries({
        Rendered: base,
        Twice: base,
        Inherits: base,
        Marker: base,
        NotExported: cardDef,
        Mixed: cardDef,
        Root: cardDef,
      })) {
        let { icon } = await resolveOne(files, 'cards.gts', name);
        assert.deepEqual(icon, { kind: 'pending', fallback }, name);
      }
      let { icon } = await resolveOne(files, 'cards.gts', 'NoIcon');
      assert.strictEqual(icon, undefined, 'BaseDef declares no icon');
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'cards.gts', 'Twice')),
        [],
        'an icon only a render can tell does not reject',
      );
    });

    test("gives an error for an icon a tab can't load", async function (assert) {
      let definitions = await resolveAll(
        {
          'cards.gts': `
${CARD_API}
import Gone from './gone';
import NoSuchIcon from '@cardstack/boxel-icons/no-such-icon';
import LongIcon from '@cardstack/boxel-icons/${'a'.repeat(300)}';
import { Misspelled } from '@cardstack/boxel-ui/icons';
export class A extends CardDef { static icon = Gone; }
export class B extends CardDef { static icon = NoSuchIcon; }
export class C extends CardDef { static icon = LongIcon; }
export class D extends CardDef { static icon = Misspelled; }
export class E extends CardDef {}
`,
        },
        'cards.gts',
      );
      let errorModule = (name: string) => {
        let entry = definitions[name];
        return 'error' in entry ? entry.error.module : undefined;
      };
      assert.strictEqual(errorModule('A'), `${REALM}gone`);
      assert.strictEqual(
        errorModule('B'),
        '@cardstack/boxel-icons/no-such-icon',
      );
      assert.strictEqual(
        errorModule('C'),
        `@cardstack/boxel-icons/${'a'.repeat(300)}`,
      );
      assert.strictEqual(errorModule('D'), '@cardstack/boxel-ui/icons');
      assert.strictEqual(errorModule('E'), undefined);
    });

    test('reads no module of an icon package but the icons a realm can import', async function (assert) {
      let files = {
        'cards.gts': `
${CARD_API}
import Climbs from '@cardstack/boxel-icons/../../../secret';
import Nested from '@cardstack/boxel-icons/nested/icon';
import AiBw from '@cardstack/boxel-ui/icons/ai-bw';
import { Button } from '@cardstack/boxel-ui/components';
export class A extends CardDef { static icon = Climbs; }
export class B extends CardDef { static icon = Nested; }
export class C extends CardDef { static icon = AiBw; }
export class D extends CardDef { static icon = Button; }
`,
      };
      let asked = new Set<string>();
      let context = contextFor(REALM, files);
      let result = await resolveModuleDefinitions(
        await parseModuleIR(`${REALM}cards.gts`, files['cards.gts']),
        {
          ...context,
          lookupIconModuleIR(identifier) {
            asked.add(identifier);
            return context.lookupIconModuleIR(identifier);
          },
        },
      );
      let definitions = 'error' in result ? {} : result.definitions;
      let kinds = Object.entries(definitions).map(([name, entry]) => [
        name,
        'definition' in entry ? entry.definition.icon?.kind : 'error',
      ]);
      assert.deepEqual(kinds, [
        ['A', 'pending'],
        ['B', 'pending'],
        ['C', 'pending'],
        ['D', 'pending'],
      ]);
      assert.deepEqual(
        [...asked],
        ['@cardstack/boxel-icons/captions'],
        'only the icon of CardDef is read',
      );
    });

    test('still rejects a parent imported from an icon module', async function (assert) {
      let definition = await resolveOne(
        {
          'cards.gts': `
${CARD_API}
import { BoxelIcon } from '@cardstack/boxel-ui/icons';
export class Odd extends BoxelIcon { @field name = contains(StringField); }
`,
        },
        'cards.gts',
        'Odd',
      );
      assert.deepEqual(
        reasonsOf(definition).map(({ code }) => code),
        ['non-realm-definition'],
      );
    });

    // Realm definitions are built on the base realm's, which are read with
    // the same parser. A base module that hides part of a definition from it
    // would reject every definition that reaches it.
    test('reads every base realm definition in full', async function (assert) {
      let dir = REPO_REALMS['@cardstack/base/'];
      let problems: unknown[] = [];
      let count = 0;
      for (let file of sourceFiles(dir)) {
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
            'error' in entry
              ? entry.error
              : (reasonsOf(entry.definition)[0] ??
                (entry.definition.icon?.kind === 'pending'
                  ? 'an icon that needs a render'
                  : undefined));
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
    let modules: Record<string, string> = {
      ...FIXTURE,
      'icons.gts': ICON_FIXTURE['icons.gts'],
      'icon-cards.gts': ICON_FIXTURE['icon-cards.gts'],
    };

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(realmURL),
      permissions: { '*': ['read'] },
      fileSystem: {
        ...FIXTURE,
        ...ICON_FIXTURE,
        ...Object.fromEntries(
          ICON_CARDS.map((name) => [
            `${name}/1.json`,
            {
              data: {
                type: 'card',
                meta: { adoptsFrom: { module: rri('../icon-cards'), name } },
              },
            },
          ]),
        ),
      },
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
        Object.keys(modules).sort(),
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
        let resolved = await resolveFile(realmURL, modules, file);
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
              icon: _icon,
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

    test('every literal icon in a fixture realm', async function (assert) {
      let rows = (await dbAdapter.execute(
        `SELECT DISTINCT types->>0 AS type, icon_html FROM boxel_index WHERE realm_url = $1`,
        { bind: [realmURL] },
      )) as unknown as { type: string; icon_html: string | null }[];
      let kinds: Record<string, string | undefined> = {};
      for (let { type, icon_html } of rows) {
        let slash = type.lastIndexOf('/');
        let module = type.slice(0, slash);
        let name = type.slice(slash + 1);
        let context = contextFor(realmURL, modules);
        let resolved = await resolveModuleDefinitions(
          (await context.lookupModuleIR(rri(module))) as ModuleIR,
          context,
        );
        let entry =
          'error' in resolved ? undefined : resolved.definitions[name];
        if (!entry || 'error' in entry) {
          throw new Error(`no definition for ${type}`);
        }
        let { icon } = entry.definition;
        kinds[name] = icon?.kind;
        if (icon?.kind === 'literal') {
          assert.strictEqual(
            normalizeIcon(icon.svg),
            normalizeIcon(icon_html ?? ''),
            type,
          );
        }
      }
      let { DynamicIcon, ...others } = kinds;
      assert.strictEqual(DynamicIcon, 'pending');
      for (let name of [...ICON_CARDS, 'GtsFileDef', 'MarkdownDef']) {
        if (name !== 'DynamicIcon') {
          assert.strictEqual(others[name], 'literal', name);
        }
      }
    });
  });
});
