import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename, join } from 'path';
import { readdirSync } from 'fs';
import { JSDOM } from 'jsdom';
import {
  baseRealmRRI,
  rri,
  trimExecutableExtension,
  type CodeRef,
  type Definition,
  type ErrorEntry,
  type FieldDefinition,
  type ModuleDefinitionResult,
} from '@cardstack/runtime-common';
import {
  definitionMarkers,
  definitionProblems,
} from '@cardstack/runtime-common/definition-resolver/definition-markers';
import { importedTargets } from '@cardstack/runtime-common/definition-resolver/imported-targets';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import type {
  PlatformIconSpecifier,
  RejectReason,
  ResolvedDefinition,
} from '@cardstack/runtime-common/definition-resolver/types';
import { internFieldDefinitions } from '@cardstack/runtime-common/intern-field-definitions';
import type { ModuleIR } from '@cardstack/runtime-common/module-ir/types';
import {
  HelperTranslator,
  type ModuleSource,
} from '@cardstack/runtime-common/translator/helpers';
import type { PgAdapter } from '@cardstack/postgres';
import {
  REPO_REALMS,
  contextFor,
  readModule,
  repoModule,
} from './helpers/definition-resolver.ts';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { setupPermissionedRealmCached } from './helpers/index.ts';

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

async function resolveFile(
  realmURL: string,
  files: Record<string, string>,
  file: string,
) {
  return await resolveModuleDefinitions(
    await readModule(realmURL + file, files[file]),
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

function computedOf(definition: ResolvedDefinition, name: string) {
  return definition.fieldDefs[definition.fields[name]].computed;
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
export const Priority = enumField(StringField, { options: ['low'] });

export class Shape extends CardDef {
  static displayName = 'Shape';
  @field start = contains(Point);
  @field end = contains(Point);
  @field corners = containsMany(Point);
  @field level = contains(Level);
  @field status = contains(Status);
  @field priority = contains(Priority);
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
  'money.gts': `
import { fx, jq } from '@cardstack/bxl';
export const half = jq\`def half(x): x / 2;\`;
export const netOf = fx\`def netOf(amount; pct): amount - half(amount * pct / 100);\`;
`,
  'computed.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import NumberField from '@cardstack/base/number';
import { half, netOf } from './money';
import { Person } from './person';

export class RangeField extends FieldDef {
  @field low = contains(NumberField);
  @field high = contains(NumberField);
}
export class Invoice extends CardDef {
  static displayName = 'Invoice';
  @field subtotal = contains(NumberField);
  @field payer = linksTo(() => Person);
  @field payers = linksToMany(() => Person, {
    query: { filter: { eq: { firstName: 'Ada' } } },
  });
  @field net = contains(NumberField, {
    computeVia: bxl.with({ half, netOf })\`netOf(Subtotal; 10)\`,
  });
  @field payerName = contains(StringField, { computeVia: bxl\`Payer.FirstName\` });
  @field payerCount = contains(NumberField, { computeVia: bxl(jq\`.payers | length\`) });
  @field range = contains(RangeField, {
    computeVia: bxl(jq\`{ low: 0, high: .subtotal }\`, { as: RangeField }),
  });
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

    test('gives each formula its helpers and reads', async function (assert) {
      let invoice = await resolveOne(FIXTURE, 'computed.gts', 'Invoice');
      assert.deepEqual(invoice.translation, { status: 'authored' });
      assert.deepEqual(computedOf(invoice, 'net'), {
        mode: 'tag',
        source: 'netOf(Subtotal; 10)',
        with: { half: 'half', netOf: 'netOf' },
        reads: ['subtotal'],
      });
      assert.deepEqual(invoice.helpers, {
        half: {
          defined: { module: rri(`${REALM}money`), name: 'half' },
          mode: 'jq',
          source: 'def half(x): x / 2;',
          calls: [],
        },
        netOf: {
          defined: { module: rri(`${REALM}money`), name: 'netOf' },
          mode: 'fx',
          source: 'def netOf(amount; pct): amount - half(amount * pct / 100);',
          calls: ['half'],
        },
      });
      assert.deepEqual(
        computedOf(invoice, 'payerName'),
        {
          mode: 'tag',
          source: 'Payer.FirstName',
          with: {},
          reads: ['payer.firstName'],
        },
        'a read through a link',
      );
      assert.deepEqual(computedOf(invoice, 'range')!.as, {
        module: rri(`${REALM}computed`),
        name: 'RangeField',
      });
      assert.deepEqual(computedOf(invoice, 'payerCount')!.tainted, {
        reason: 'reads-query-field',
        path: 'payers',
      });
      assert.strictEqual(
        computedOf(invoice, 'cardTitle'),
        undefined,
        'a base realm field computed in JavaScript is only marked computed',
      );
      let range = await resolveOne(FIXTURE, 'computed.gts', 'RangeField');
      assert.deepEqual(range.helpers, {}, 'only what its own formulas reach');
    });

    test('finds a helper through re-exports, for an inherited formula', async function (assert) {
      let files = {
        'math.gts': `import { jq } from '@cardstack/bxl';
export const twice = jq\`def twice(x): x * 2;\`;
export const unused = jq\`def unused(x): x;\`;`,
        'lib.gts': `export * from './math';`,
        'parent.gts': `
${CARD_API}
import { bxl } from '@cardstack/bxl';
import * as lib from './lib';
export class Parent extends CardDef {
  @field size = contains(StringField);
  @field double = contains(StringField, {
    computeVia: bxl.with({ twice: lib.twice, unused: lib.unused })\`twice(Size)\`,
  });
}`,
        'child.gts': `import { Parent } from './parent';
export class Child extends Parent {}`,
      };
      let child = await resolveOne(files, 'child.gts', 'Child');
      assert.deepEqual(child.translation, { status: 'authored' });
      assert.deepEqual(Object.keys(child.helpers), ['twice']);
      assert.deepEqual(child.helpers.twice.defined, {
        module: rri(`${REALM}math`),
        name: 'twice',
      });
      assert.deepEqual(computedOf(child, 'double')!.with, { twice: 'twice' });
    });

    test('keeps helpers that share a name apart', async function (assert) {
      let helper = (name: string, body: string) =>
        `export const ${name} = jq\`def ${name}(x): ${body};\`;`;
      let files = {
        'x.gts': `import { jq } from '@cardstack/bxl';
${helper('markup', 'x * 2')}
${helper('cost', 'markup(x) + 1')}`,
        'y.gts': `import { jq } from '@cardstack/bxl';
${helper('markup', 'x * 3')}`,
        'a.gts': `
${CARD_API}
import { bxl } from '@cardstack/bxl';
import { markup, cost } from './x';
import { markup as otherMarkup } from './y';
export class Card extends CardDef {
  @field size = contains(StringField);
  @field a = contains(StringField, { computeVia: bxl.with({ markup, cost })\`cost(Size)\` });
  @field b = contains(StringField, { computeVia: bxl.with({ markup: otherMarkup, cost })\`cost(Size)\` });
  @field c = contains(StringField, { computeVia: bxl.with({ markup })\`markup(Size)\` });
}`,
      };
      let card = await resolveOne(files, 'a.gts', 'Card');
      assert.deepEqual(computedOf(card, 'a')!.with, {
        cost: 'cost',
        markup: 'markup',
      });
      assert.deepEqual(computedOf(card, 'b')!.with, {
        cost: 'cost#2',
        markup: 'markup#2',
      });
      assert.deepEqual(computedOf(card, 'c')!.with, { markup: 'markup' });
      assert.deepEqual(
        Object.entries(card.helpers).map(([key, { defined, calls }]) => [
          key,
          `${defined.module.slice(REALM.length)}/${defined.name}`,
          calls,
        ]),
        [
          ['markup', 'x/markup', []],
          ['cost', 'x/cost', ['markup']],
          ['markup#2', 'y/markup', []],
          ['cost#2', 'x/cost', ['markup#2']],
        ],
      );
    });

    test('follows each helper once, however many others call it', async function (assert) {
      let names = Array.from({ length: 40 }, (_, i) => `step${i}`);
      let helpers = names.map(
        (name, i) =>
          `export const ${name} = jq\`def ${name}(x): ${
            i < 2 ? 'x' : `step${i - 1}(x) + step${i - 2}(x)`
          };\`;`,
      );
      let card = await resolveOne(
        {
          'a.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
${helpers.join('\n')}
export class Card extends CardDef {
  @field size = contains(StringField);
  @field last = contains(StringField, {
    computeVia: bxl.with({ ${names.join(', ')} })(jq\`step39(.size)\`),
  });
}`,
        },
        'a.gts',
        'Card',
      );
      assert.strictEqual(Object.keys(card.helpers).length, 40);
      assert.deepEqual(card.helpers.step39.calls, ['step37', 'step38']);
    });

    test('rejects a helper cycle across modules on every definition that reaches it', async function (assert) {
      let files = {
        'x.gts': `import { jq } from '@cardstack/bxl';
export const ping = jq\`def ping(x): pong(x);\`;`,
        'y.gts': `import { jq } from '@cardstack/bxl';
export const pong = jq\`def pong(x): ping(x);\`;`,
        'a.gts': `
${CARD_API}
import { bxl } from '@cardstack/bxl';
import { ping } from './x';
import { pong } from './y';
export class Card extends CardDef {
  @field size = contains(StringField);
  @field looped = contains(StringField, { computeVia: bxl.with({ ping, pong })\`ping(Size)\` });
}
export class Linking extends CardDef { @field card = linksTo(Card); }`,
        'b.gts': `import { Card } from './a';
export class Child extends Card {}`,
      };
      let card = await resolveOne(files, 'a.gts', 'Card');
      assert.deepEqual(
        reasonsOf(card).map(({ code, field, at, module }) => [
          code,
          field,
          at,
          module,
        ]),
        [['recursive-helper', 'looped', undefined, rri(`${REALM}y`)]],
      );
      assert.true(
        textAt(files['y.gts'], reasonsOf(card)[0]).startsWith('jq`def pong'),
      );
      assert.true(fieldOf(card, 'looped').isComputed);
      assert.strictEqual(computedOf(card, 'looped'), undefined);
      assert.deepEqual(card.helpers, {});
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'b.gts', 'Child')).map(
          ({ code, field, at }) => [code, field, at],
        ),
        [
          [
            'recursive-helper',
            'looped',
            { module: rri(`${REALM}a`), name: 'Card' },
          ],
        ],
      );
      assert.deepEqual(
        (await resolveOne(files, 'a.gts', 'Linking')).translation,
        { status: 'authored' },
      );
    });

    test('gives a formula or helper that cannot be used one reason, where the fault is', async function (assert) {
      let helpers = `import { fx, jq } from '@cardstack/bxl';
export const misnamed = jq\`def other(x): x;\`;
export const clock = fx\`def clock(x): NOW();\`;
export const fine = jq\`def fine(x): x;\`;
export const caller = jq\`def caller(x): fine(x);\`;
export const value = 3;
export const formula = fx\`def twice(n): n * 2; twice(Price)\`;`;
      let interpolated = `import { jq } from '@cardstack/bxl';
export const filled = jq\`def filled(x): x * ${'${'}2};\`;`;
      let source = `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import Component from '@glimmer/component';
import { misnamed, clock, fine, caller, value, formula } from './helpers';
import { filled } from './interpolated';
import { packaged } from 'some-package';
class Hidden extends FieldDef {}
export class Widget extends Component {}
export class Misnamed extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ misnamed })\`misnamed(1)\` }); }
export class Clock extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ clock })\`clock(1)\` }); }
export class Key extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ ok: fine })\`ok(1)\` }); }
export class Value extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ value })\`value(1)\` }); }
export class Packaged extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ packaged })\`packaged(1)\` }); }
export class Formula extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ formula })\`formula(1)\` }); }
export class Filled extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ filled })\`filled(1)\` }); }
export class Unknown extends CardDef { @field f = contains(StringField, { computeVia: bxl\`fine(1)\` }); }
export class Omitted extends CardDef { @field f = contains(StringField, { computeVia: bxl.with({ caller })\`caller(1)\` }); }
export class AsWidget extends CardDef { @field f = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Widget }) }); }
export class As extends CardDef { @field f = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Hidden }) }); }
export class AsType extends CardDef { @field f = contains(Hidden, { computeVia: bxl(jq\`{}\`, { as: Hidden }) }); }
`;
      let files = {
        'a.gts': source,
        'helpers.gts': helpers,
        'interpolated.gts': interpolated,
      };
      for (let [name, code, file, text] of [
        ['Misnamed', 'helper-name-mismatch', 'helpers', 'jq`def other'],
        ['Clock', 'derive-call-banned', 'helpers', 'fx`def clock'],
        ['Key', 'with-key-mismatch', 'a', 'bxl.with({ ok'],
        ['Value', 'helper-not-one-def', 'a', 'bxl.with({ value'],
        ['Packaged', 'helper-not-one-def', 'a', 'bxl.with({ packaged'],
        ['Formula', 'helper-not-one-def', 'helpers', 'fx`def twice'],
        ['Filled', 'bxl-interpolation', 'interpolated', 'jq`def filled'],
        ['Unknown', 'unknown-helper', 'a', 'bxl`fine'],
        ['Omitted', 'unknown-helper', 'a', 'bxl.with({ caller'],
        ['AsWidget', 'bxl-options', 'a', 'bxl(jq`{}`'],
        ['As', 'bxl-options', 'a', 'bxl(jq`{}`'],
      ]) {
        let reasons = reasonsOf(await resolveOne(files, 'a.gts', name));
        assert.deepEqual(
          reasons.map((r) => [r.code, r.field, r.module]),
          [[code, 'f', `${REALM}${file}`]] as any,
          name,
        );
        assert.true(
          textAt((files as any)[`${file}.gts`], reasons[0]).startsWith(text),
          `${name}: ${textAt((files as any)[`${file}.gts`], reasons[0])}`,
        );
      }
      let asType = await resolveOne(files, 'a.gts', 'AsType');
      assert.deepEqual(computedOf(asType, 'f')!.as as any, {
        type: 'fieldOf',
        field: 'f',
        card: { module: `${REALM}a`, name: 'AsType' },
      });
    });

    // Lint judges a formula with the module it is in, and what it could look up
    // of the helpers from others. Without that, what it reports has to hold
    // whatever those helpers are.
    test('rejects every formula lint reports', async function (assert) {
      let helpers = `
import { fx, jq } from '@cardstack/bxl';
export const twice = fx\`def twice(n): n * 2;\`;
export const pick = jq\`def pick(a; b): a // b;\`;
export const rate = jq\`def rate: 0.2;\`;
export const since = jq\`def since(d): now - d;\`;
export const sum = jq\`def sum(a; b): a + b;\`;
export const loop = jq\`def loop(n): loop(n);\`;
export const broken = jq\`def broken(n): (n;\`;
export const pair = jq\`def pair(n): n; def other: 1;\`;
`;
      // Each formula with the code it is rejected with.
      let formulas: [string, string][] = [
        ['bxl`Price * 2`', 'accepted'],
        ['bxl`(Price * 2`', 'bxl-syntax'],
        ['bxl`price`', 'unknown-helper'],
        ['bxl(jq`.. | numbers`)', 'derive-recursive-descent-banned'],
        ['bxl.with({ twice })`twice(Price) + Twice`', 'accepted'],
        ['bxl.with({ twice })`twice(Price; 2)`', 'unknown-helper'],
        ['bxl.with({ twice })`TODAY() & twice(Price)`', 'derive-call-banned'],
        ['bxl.with({ pick, rate })`pick(Price; rate) * rate`', 'accepted'],
        ['bxl.with({ pick, rate })`pick(Price; rate) * tax`', 'unknown-helper'],
        ['bxl.with({ rate })(jq`{ rate: .rate, r: rate }`)', 'accepted'],
        ['bxl.with({ local, twice })`local(Price)`', 'accepted'],
        ['bxl.with({ local })`local(Price)`', 'unknown-helper'],
        ['bxl.with({ since })`since(Price)`', 'derive-call-banned'],
        ['bxl.with({ sum })`sum(Price; 1)`', 'helper-shadows-builtin'],
        ['bxl.with({ loop })`loop(Price)`', 'recursive-helper'],
        ['bxl.with({ broken })`broken(Price)`', 'bxl-syntax'],
        ['bxl.with({ pair })`pair(Price)`', 'helper-not-one-def'],
      ];
      // What each formula is: the resolver's answer, lint's from the module
      // alone, and lint's with what its imports were found to be.
      let judge = async (imported: boolean) => {
        let source = `
${CARD_API}
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
${
  imported
    ? `import { fx, jq } from '@cardstack/bxl';
import { twice, pick, rate, since, sum, loop, broken, pair } from './helpers';`
    : helpers
}
export const local = fx\`def local(n): twice(n) + 1;\`;
${formulas
  .map(
    ([formula], i) =>
      `export class C${i} extends CardDef { @field f = contains(NumberField, { computeVia: ${formula} }); }`,
  )
  .join('\n')}
`;
        let files = { 'a.gts': source, 'helpers.ts': helpers };
        let module = await readModule(`${REALM}a.gts`, source);
        let { ir } = module;
        let targets = await importedTargets(
          module,
          contextFor(REALM, files).lookupModule,
        );
        return await Promise.all(
          formulas.map(async (_, i) => {
            let name = `C${i}`;
            let resolved = reasonsOf(await resolveOne(files, 'a.gts', name));
            // Lint is given the one card, since it reports a fault in a helper
            // once for the whole module.
            let card = {
              ...ir,
              classes: ir.classes.filter(({ local }) => local === name),
            };
            return [
              resolved,
              definitionProblems(card),
              definitionProblems(card, targets),
            ].map((found) => found.map(({ code }) => code));
          }),
        );
      };
      let [here, elsewhere] = [await judge(false), await judge(true)];
      for (let [i, [formula, expected]] of formulas.entries()) {
        let codes = expected === 'accepted' ? [] : [expected];
        assert.deepEqual(here[i], [codes, codes, codes], formula);
        let [resolved, , lookedUp] = elsewhere[i];
        assert.deepEqual(
          [resolved, lookedUp],
          [codes, codes],
          `${formula}, imported`,
        );
      }
      // An imported helper hides only the faults it could explain.
      assert.deepEqual(
        formulas.flatMap(([formula], i) =>
          elsewhere[i][1].map((code) => [formula, code]),
        ),
        formulas.filter(([formula]) =>
          [
            'bxl`(Price * 2`',
            'bxl`price`',
            'bxl(jq`.. | numbers`)',
            'bxl.with({ twice })`TODAY() & twice(Price)`',
            'bxl.with({ pick, rate })`pick(Price; rate) * tax`',
            'bxl.with({ local })`local(Price)`',
          ].includes(formula),
        ),
      );
    });

    test('rejects each class lint says is not a definition, and no other', async function (assert) {
      let files: Record<string, string> = {
        'fields.gts': `
${CARD_API}
import { Packaged } from 'some-package';
import { looped } from './a';
export class Good extends FieldDef { @field s = contains(StringField); }
export class Leaves extends Packaged {}
export class Panel extends Packaged { @tracked open = false; }
export class Plain {}
export class Derived extends Plain {}
export class Made extends make(FieldDef) {}
export const notClass = () => looped;
export const Alias = Good;
export { Packaged };
export { default as Text } from '@cardstack/base/string';
`,
        'index.gts': `export * from './fields'; export { Good as Renamed } from './index';`,
      };
      // Each class body's codes. Lint gives them all but those marked as
      // another module's to report.
      let cases: [string, string[], 'elsewhere'?][] = [
        ['extends CardDef { @field f = contains(Good); }', []],
        ['extends CardDef { @field f = contains(ns.Good); }', []],
        ['extends CardDef { @field f = contains(Text); }', []],
        ['extends Good {}', []],
        [
          'extends CardDef { @field f = contains(Packaged); }',
          ['non-realm-definition'],
        ],
        [
          'extends CardDef { @field f = contains(Direct); }',
          ['non-realm-definition'],
        ],
        [
          'extends CardDef { @field f = linksTo(() => Leaves); }',
          ['non-realm-definition'],
        ],
        [
          'extends CardDef { @field f = contains(ns.Leaves); }',
          ['non-realm-definition'],
        ],
        [
          'extends Leaves { @field f = contains(StringField); }',
          ['non-realm-definition'],
        ],
        [
          'extends Direct { @field f = contains(StringField); }',
          ['non-realm-definition'],
        ],
        // Neither is a definition, so there is nothing to reject.
        ['extends Direct {}', []],
        ['extends Panel { static icon = Good; }', []],
        [
          'extends CardDef { @field f = contains(notClass); }',
          ['class-factory'],
        ],
        ['extends CardDef { @field f = contains(Alias); }', ['class-factory']],
        [
          'extends CardDef { @field f = contains(Derived); }',
          ['class-factory'],
        ],
        ['extends CardDef { @field f = contains(Mine); }', ['class-factory']],
        [
          'extends CardDef { @field f = contains(Made); }',
          ['non-literal-extends'],
          'elsewhere',
        ],
        [
          'extends CardDef { @field f = contains(FieldDef, { computeVia: bxl(jq`{}`, { as: Good }) }); }',
          [],
        ],
        ...['Panel', 'notClass', 'Direct', 'Mine', 'Hidden', 'Shown'].map(
          (as): [string, string[]] => [
            `extends CardDef { @field f = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: ${as} }) }); }`,
            as === 'Shown' ? [] : ['bxl-options'],
          ],
        ),
        [
          'extends CardDef { @field h = contains(Hidden); @field f = contains(FieldDef, { computeVia: bxl(jq`{}`, { as: Hidden }) }); }',
          [],
        ],
      ];
      files['a.gts'] = `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import { Packaged as Direct } from 'some-package';
import { Good, Packaged, Leaves, Panel, Derived, Made, Text, Alias, notClass } from './index';
import * as ns from './index';
class Mine {}
class Hidden extends FieldDef {}
export class Shown extends FieldDef {}
export const looped = 1;
${cases.map(([body], i) => `export class C${i} ${body}`).join('\n')}
`;
      let module = await readModule(`${REALM}a.gts`, files['a.gts']);
      let { lookupModule } = contextFor(REALM, files);
      let targets = await importedTargets(module, lookupModule);
      let shared = ['Mine', 'Hidden', 'Shown'];
      let resolved = await resolveAll(files, 'a.gts');
      for (let [i, [body, codes, reportedBy]] of cases.entries()) {
        let entry = resolved[`C${i}`];
        assert.deepEqual(
          // A class that isn't a definition has no entry.
          entry
            ? 'error' in entry
              ? [entry.error.message]
              : reasonsOf(entry.definition).map(({ code }) => code)
            : [],
          codes as any,
          `the resolver: ${body}`,
        );
        let ir = {
          ...module.ir,
          classes: module.ir.classes.filter(
            ({ local }) => local === `C${i}` || shared.includes(local),
          ),
        };
        assert.deepEqual(
          [
            ...definitionMarkers(ir, targets).map(({ reason }) => reason),
            ...definitionProblems(ir, targets).map(({ code }) => code),
          ],
          (reportedBy ? [] : codes) as any,
          `lint: ${body}`,
        );
      }

      // A module that can't be had leaves only what depends on it unsaid.
      delete files['fields.gts'];
      assert.deepEqual(
        await importedTargets(module, contextFor(REALM, files).lookupModule),
        {},
      );
    });

    test('rejects what lint reports in a class the module keeps to itself, and nothing lint leaves out', async function (assert) {
      let files: Record<string, string> = {
        'parts.gts': `import { Packaged } from 'some-package'; export class Fancy extends Packaged {}`,
        'helpers.ts': `import { jq } from '@cardstack/bxl'; export const since = jq\`def since(d): now - d;\`;`,
      };
      // Each module with the codes of its exported definitions.
      let cases: [string, string[]][] = [
        // Everything wrong in the parent is declared again.
        [
          `class B extends CardDef {
  static icon = makeIcon();
  @field type = contains(Fancy);
  @field js = contains(StringField, { computeVia() { return document.title; } });
  @field formula = contains(StringField, { computeVia: bxl.with({ since })\`since(Type)\` });
  @field as = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Fancy }) });
  @field held = contains(OnlyHeldByParent);
}
class OnlyHeldByParent extends FieldDef { @field type = contains(Fancy); }
class Icon {}
export class C extends B {
  static icon = Icon;
  @field type = contains(StringField);
  @field js = contains(StringField);
  @field formula = contains(StringField);
  @field as = contains(StringField);
  @field held = contains(StringField);
}`,
          [],
        ],
        // One of two definitions still has the parent's field.
        [
          `class B extends CardDef { @field type = contains(Fancy); }
export class C extends B { @field type = contains(StringField); }
export class D extends B {}`,
          ['non-realm-definition'],
        ],
        ['class Unused extends CardDef { @field type = contains(Fancy); }', []],
        [
          `class Held extends FieldDef { @field type = contains(Fancy); }
export class C extends CardDef { @field held = contains(Held); }`,
          ['non-realm-definition'],
        ],
        // The field that holds the shape is declared again with another type.
        [
          `class Shape extends FieldDef {}
class B extends CardDef { @field shape = contains(Shape); }
export class C extends B {
  @field shape = contains(StringField);
  @field made = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Shape }) });
}`,
          ['bxl-options'],
        ],
        [
          `class B extends FieldDef { static [fieldSerializer] = 'no-such-serializer'; }
export class C extends B { static [fieldSerializer] = 'date'; }`,
          [],
        ],
      ];
      for (let [body, codes] of cases) {
        files['a.gts'] = `
${CARD_API}
import { fieldSerializer } from '@cardstack/runtime-common';
import { bxl, jq } from '@cardstack/bxl';
import { Fancy } from './parts';
import { since } from './helpers';
${body}
`;
        let module = await readModule(`${REALM}a.gts`, files['a.gts']);
        let targets = await importedTargets(
          module,
          contextFor(REALM, files).lookupModule,
        );
        let resolved = Object.values(await resolveAll(files, 'a.gts'));
        let resolverCodes = resolved.flatMap((entry) =>
          'error' in entry
            ? [entry.error.message]
            : reasonsOf(entry.definition).map(({ code }) => code),
        );
        assert.deepEqual(
          [...new Set(resolverCodes)],
          codes as any,
          `the resolver: ${body}`,
        );
        assert.deepEqual(
          [
            ...definitionMarkers(module.ir, targets).map(
              ({ reason }) => reason,
            ),
            ...definitionProblems(module.ir, targets).map(({ code }) => code),
          ],
          codes as any,
          `lint: ${body}`,
        );
      }
    });

    test('gives a JavaScript computed field the formula its body translates to', async function (assert) {
      let total =
        'function (this: Order) { return withTax(this.price * this.count); }';
      let source = `
${CARD_API}
import NumberField from '@cardstack/base/number';
import { withTax } from './money';
export class Line extends FieldDef {
  @field price = contains(NumberField);
  @field count = contains(NumberField);
  @field total = contains(NumberField, {
    computeVia: ${total},
  });
  @field label = contains(StringField, {
    computeVia() { return this.price ?? 'free'; },
  });
}
export class Order extends CardDef {
  @field line = contains(Line);
  @field others = linksToMany(() => Order, { query: { filter: { eq: { cardTitle: 'x' } } } });
  @field lineTotal = contains(NumberField, {
    computeVia: function (this: Order) { return this.line?.total; },
  });
  @field first = contains(StringField, {
    computeVia: function (this: Order) { return this.others?.[0]?.cardTitle; },
  });
}
export class Rush extends Order {}
`;
      let files = {
        'a.gts': source,
        'money.ts': `import { rate } from './rate';
export function withTax(amount: number) { return amount + rate(amount); }`,
        'rate.ts': `export const rate = (amount: number) => amount * 0.2;`,
      };

      let line = await resolveOne(files, 'a.gts', 'Line');
      assert.deepEqual(line.translation, {
        status: 'translated',
        fields: ['total', 'label'],
      });
      assert.deepEqual(computedOf(line, 'total'), {
        mode: 'jq',
        source: 'helper_withTax(js_mul(.price; .count))',
        with: { helper_rate: 'helper_rate', helper_withTax: 'helper_withTax' },
        reads: ['count', 'price'],
      });
      assert.deepEqual(
        Object.entries(line.helpers).map(([key, { defined, calls }]) => [
          key,
          defined,
          calls,
        ]),
        [
          ['helper_rate', { module: `${REALM}rate`, name: 'helper_rate' }, []],
          [
            'helper_withTax',
            { module: `${REALM}money`, name: 'helper_withTax' },
            ['helper_rate'],
          ],
        ] as any,
        'each helper has the name the codemod exports it under',
      );
      let translation = await new HelperTranslator(async (specifier) =>
        readModule(
          `${REALM}${specifier.slice(2)}.ts`,
          (files as any)[`${specifier.slice(2)}.ts`],
        ),
      ).translateComputeVia(total, await readModule(`${REALM}a.gts`, source));
      if (translation.status === 'rejected') {
        throw new Error(JSON.stringify(translation.reasons));
      }
      assert.deepEqual(
        [
          computedOf(line, 'total')!.source,
          line.helpers.helper_withTax.source,
          line.helpers.helper_rate.source,
        ],
        [
          translation.formula.source,
          translation.helpers.helper_withTax.source,
          translation.helpers.helper_rate.source,
        ],
        'the source is what the translator gives the codemod',
      );

      for (let name of ['Order', 'Rush']) {
        let order = await resolveOne(files, 'a.gts', name);
        assert.deepEqual(
          order.translation,
          { status: 'translated', fields: ['lineTotal', 'first'] },
          `${name} names its own fields, not those of a type it holds`,
        );
        assert.deepEqual(computedOf(order, 'lineTotal')!.reads, ['line.total']);
        assert.strictEqual(computedOf(order, 'lineTotal')!.tainted, undefined);
        assert.deepEqual(computedOf(order, 'first')!.tainted, {
          reason: 'reads-query-field',
          path: 'others',
        });
      }
    });

    test('names the class of a value a JavaScript body builds', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
class Price extends FieldDef { @field label = contains(StringField); }
export class Policy extends FieldDef {
  @field label = contains(StringField);
  @field holders = linksToMany(() => Order, { query: { filter: { eq: { cardTitle: 'x' } } } });
}
export class Order extends CardDef {
  @field name = contains(StringField);
  @field policy = contains(Policy);
  @field price = contains(Price, {
    computeVia: function (this: Order) { return new Price({ label: this.name }); },
  });
  @field prices = containsMany(Price, {
    computeVia: function (this: Order) { return [{ label: this.name }]; },
  });
  @field fromPolicy = contains(Price, {
    computeVia: function (this: Order) { return this.name ? new Price() : this.policy; },
  });
}
`,
        'b.gts': `import { Order } from './a'; export class Rush extends Order {}`,
      };
      for (let [file, name] of [
        ['a.gts', 'Order'],
        ['b.gts', 'Rush'],
      ]) {
        let order = await resolveOne(files, file, name);
        assert.deepEqual(order.translation, {
          status: 'translated',
          fields: ['price', 'prices', 'fromPolicy'],
        });
        for (let [field, source] of [
          ['price', '{ "label": .name }'],
          ['prices', '[{ "label": .name }]'],
          ['fromPolicy', 'if js_truthy(.name) then {} else .policy end'],
        ]) {
          let computed = computedOf(order, field)!;
          assert.strictEqual(computed.source, source, `${name}.${field}`);
          let as = computed.as as any;
          assert.strictEqual(as?.type, 'fieldOf', `${name}.${field}`);
          assert.strictEqual(as?.card.name, name);
          assert.strictEqual(computed.tainted, undefined);
        }
      }
    });

    test('rejects a definition with a JavaScript body that does not translate', async function (assert) {
      let source = `
${CARD_API}
import { stamp } from './stamp';
export class Card extends CardDef {
  @field name = contains(StringField);
  @field copy = contains(StringField, { computeVia: function () { return this.name; } });
  @field age = contains(StringField, { computeVia: function () { return Date.now(); } });
  @field stamped = contains(StringField, { computeVia: function () { return stamp(this.name); } });
}
`;
      let stamp = `export function stamp(name: string) { return name + Math.random(); }`;
      let files = { 'a.gts': source, 'stamp.ts': stamp };
      let card = await resolveOne(files, 'a.gts', 'Card');
      let reasons = reasonsOf(card);
      assert.deepEqual(
        reasons.map(({ code, field, at, module }) => [code, field, at, module]),
        [
          ['reads-clock', 'age', undefined, `${REALM}a`],
          ['reads-random', 'stamped', undefined, `${REALM}stamp`],
        ] as any,
      );
      assert.strictEqual(textAt(source, reasons[0]), 'Date.now()');
      assert.strictEqual(textAt(stamp, reasons[1]), 'Math.random()');
      assert.strictEqual(computedOf(card, 'copy')!.source, '.name');
      for (let name of ['age', 'stamped']) {
        assert.true(fieldOf(card, name).isComputed);
        assert.strictEqual(computedOf(card, name), undefined, name);
      }
    });

    test('gives an error when a JavaScript body calls into a module that is missing', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import { gone } from './gone';
export class Calls extends CardDef {
  @field f = contains(StringField, { computeVia: function () { return gone(this.id); } });
}
`,
      };
      let definitions = await resolveAll(files, 'a.gts');
      assert.deepEqual(definitions.Calls as any, {
        error: {
          module: `${REALM}gone`,
          message: `${REALM}gone, imported by ${REALM}a, does not exist`,
        },
      });
    });

    test('says which values a formula may read everything inside of', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import { JsonField } from '@cardstack/base/json-field';
export class Part extends FieldDef { @field label = contains(StringField); }
export class SubPart extends Part {}
export class Holder extends FieldDef { @field inner = contains(Part); }
export class OtherPart extends FieldDef { @field label = contains(StringField); }
export class Card extends CardDef {
  @field title = contains(StringField);
  @field part = contains(Part);
  @field parts = containsMany(Part);
  @field subPart = contains(SubPart);
  @field owner = linksTo(() => Card);

  @field primitive = contains(StringField, { computeVia: bxl(jq\`.title | tostring\`) });
  @field inside = contains(StringField, { computeVia: bxl(jq\`.owner.part.label\`) });
  @field elements = contains(StringField, { computeVia: bxl(jq\`[.parts[]] | length\`) });
  @field samePart = contains(Part, { computeVia: bxl(jq\`.subPart\`, { as: Part }) });

  @field wholePart = contains(StringField, { computeVia: bxl(jq\`.part | tostring\`) });
  @field nestedSame = contains(Holder, { computeVia: bxl(jq\`{ inner: .part }\`, { as: Holder }) });
  @field wholeComputed = contains(StringField, { computeVia: bxl(jq\`.copy | tostring\`) });
  @field copy = contains(JsonField, { computeVia: bxl(jq\`{ kept: .owner, title: .title }\`) });
  @field wholeParts = contains(StringField, { computeVia: bxl(jq\`.parts | tostring\`) });
  @field entries = contains(StringField, { computeVia: bxl(jq\`[.part[]] | length\`) });
  @field otherPart = contains(OtherPart, { computeVia: bxl(jq\`.part\`, { as: OtherPart }) });
  @field throughLink = contains(StringField, { computeVia: bxl(jq\`.owner.part | tostring\`) });
  @field wholeLink = contains(StringField, { computeVia: bxl(jq\`.owner | tostring\`) });
}
`,
      };
      let card = await resolveOne(files, 'a.gts', 'Card');
      for (let [name, wholeReads] of [
        ['primitive', undefined],
        ['inside', undefined],
        ['nestedSame', ['part']],
        ['elements', undefined],
        ['samePart', undefined],
        ['wholePart', ['part']],
        ['wholeParts', ['parts']],
        ['entries', ['part']],
        ['otherPart', ['part']],
        ['throughLink', ['owner.part']],
        ['wholeLink', ['owner']],
        ['wholeComputed', ['copy']],
      ] as [string, string[] | undefined][]) {
        let computed = computedOf(card, name);
        assert.ok(computed, `${name} has a formula`);
        assert.deepEqual(computed?.wholeReads, wholeReads, name);
      }
      assert.deepEqual(computedOf(card, 'copy')?.returnedReads, ['owner']);
    });

    test('taints a computed field that depends on a query field or an unknown path', async function (assert) {
      let files = {
        'person.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import { Gone } from './gone';
export class Person extends CardDef {
  @field name = contains(StringField);
  @field friend = linksTo(() => Person);
  @field pets = linksToMany(() => Person, { query: { filter: { eq: { name: 'x' } } } });
  @field petCount = contains(StringField, { computeVia: bxl(jq\`.pets | length\`) });
  @field jsCount = contains(StringField, { computeVia: function () { return this.pets + 1; } });
  @field jsClock = contains(StringField, { computeVia: function () { return Date.now(); } });
  @field clock = contains(StringField, { computeVia: bxl\`NOW()\` });
}
export class Broken extends CardDef { @field gone = linksTo(Gone); }`,
        'a.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import { Person, Broken } from './person';
export const firstOf = jq\`def firstOf(xs): xs | first;\`;
export class Plain extends FieldDef {
  @field label = contains(StringField);
}
export class Policy extends FieldDef {
  @field label = contains(StringField);
  @field holders = linksToMany(() => Person, { query: { filter: { eq: { name: 'x' } } } });
}
export class Slim extends FieldDef {
  @field label = contains(StringField);
  @field who = linksTo(() => Person);
}
export class Holder extends FieldDef {
  @field inner = contains(Policy);
}
export class Snapshot extends FieldDef {
  @field holders = linksToMany(() => Person);
}
export class SnapshotHolder extends FieldDef {
  @field inner = contains(Snapshot);
}
export class SubPolicy extends Policy {}
export class Hiding extends FieldDef { @field amount = makeField(); }
export class Card extends CardDef {
  @field title = contains(StringField);
  @field owner = linksTo(() => Person);
  @field broken = linksTo(() => Broken);
  @field hiding = contains(Hiding);
  @field people = linksToMany(() => Person, { query: { filter: { eq: { name: 'x' } } } });
  @field policy = contains(Policy);
  @field policies = containsMany(Policy);
  @field plain = contains(Plain);
  @field subPolicy = contains(SubPolicy);

  @field direct = contains(StringField, { computeVia: bxl(jq\`.people | length\`) });
  @field beyond = contains(StringField, { computeVia: bxl(jq\`.people[0].name\`) });
  @field byHelper = contains(StringField, { computeVia: bxl.with({ firstOf })(jq\`firstOf(.people) | .name\`) });
  @field byLink = contains(StringField, { computeVia: bxl(jq\`.owner.friend.pets | length\`) });
  @field byComputed = contains(StringField, { computeVia: bxl(jq\`.owner.petCount\`) });
  @field byOwnComputed = contains(StringField, { computeVia: bxl\`Direct\` });
  @field whole = contains(StringField, { computeVia: bxl(jq\`.policy | tostring\`) });
  @field entries = contains(StringField, { computeVia: bxl(jq\`[.policy[]] | length\`) });
  @field asPolicy = contains(Policy, { computeVia: bxl(jq\`.policy\`, { as: Policy }) });
  @field subAsPolicy = contains(Policy, { computeVia: bxl(jq\`.subPolicy\`, { as: Policy }) });
  @field asSnapshot = contains(Snapshot, { computeVia: bxl(jq\`.policy\`, { as: Snapshot }) });
  @field asSubPolicy = contains(Policy, { computeVia: bxl(jq\`.policy\`, { as: SubPolicy }) });
  @field nestedSnapshot = contains(SnapshotHolder, { computeVia: bxl(jq\`{ inner: .policy }\`, { as: SnapshotHolder }) });
  @field wholeCopy = contains(StringField, { computeVia: bxl(jq\`.policyCopy | tostring\`) });
  @field nested = contains(Holder, { computeVia: bxl(jq\`{ inner: .policy }\`, { as: Holder }) });
  @field byJavaScript = contains(StringField, { computeVia: bxl(jq\`.owner.jsCount\`) });
  @field byRejected = contains(StringField, { computeVia: bxl(jq\`.owner.clock\`) });
  @field byRejectedJavaScript = contains(StringField, { computeVia: bxl(jq\`.owner.jsClock\`) });
  @field hidden = contains(StringField, { computeVia: bxl(jq\`.hiding.amount\`) });
  @field missing = contains(StringField, { computeVia: bxl(jq\`.broken.gone.name\`) });
  @field both = contains(StringField, { computeVia: bxl(jq\`(.people | length), .broken.gone.name\`) });
  @field bothInside = contains(StringField, { computeVia: bxl(jq\`.owner.petCount, .owner.clock\`) });

  @field inside = contains(StringField, { computeVia: bxl(jq\`.policy.label\`) });
  @field policyCopy = contains(Policy, { computeVia: bxl(jq\`.policy\`) });
  @field policyCopies = containsMany(Policy, { computeVia: bxl(jq\`[.policies[]]\`) });
  @field elements = contains(StringField, { computeVia: bxl(jq\`[.policies[]] | length\`) });
  @field wholePlain = contains(StringField, { computeVia: bxl(jq\`.plain | tostring\`) });
  @field baseComputed = contains(StringField, { computeVia: bxl(jq\`.owner.cardTitle\`) });
  @field asSlim = contains(Slim, { computeVia: bxl(jq\`{ who: .owner, label: "x" }\`, { as: Slim }) });
  @field policyAsSlim = contains(Slim, { computeVia: bxl(jq\`.policy\`, { as: Slim }) });
  @field undeclared = contains(StringField, { computeVia: bxl(jq\`.cardInfo.title // .title\`) });
  @field undeclaredOnLink = contains(StringField, { computeVia: bxl(jq\`.owner.nickname.first\`) });
  @field byUndeclared = contains(StringField, { computeVia: bxl\`Undeclared\` });
  @field pastPrimitive = contains(StringField, { computeVia: bxl(jq\`.title.anything\`) });
  @field one = contains(StringField, { computeVia: bxl\`Two\` });
  @field two = contains(StringField, { computeVia: bxl\`One\` });
}
`,
      };
      let card = await resolveOne(files, 'a.gts', 'Card');
      assert.deepEqual(card.translation, { status: 'authored' });
      for (let [name, reason, path] of [
        ['direct', 'reads-query-field', 'people'],
        ['beyond', 'reads-query-field', 'people'],
        ['byHelper', 'reads-query-field', 'people'],
        ['byLink', 'reads-query-field', 'owner.friend.pets'],
        ['byComputed', 'reads-query-field', 'owner.pets'],
        ['byOwnComputed', 'reads-query-field', 'people'],
        ['whole', 'reads-query-field', 'policy.holders'],
        ['entries', 'reads-query-field', 'policy.holders'],
        ['asSnapshot', 'reads-query-field', 'policy.holders'],
        ['asSubPolicy', 'reads-query-field', 'policy.holders'],
        ['wholeCopy', 'reads-query-field', 'policyCopy.holders'],
        ['nestedSnapshot', 'reads-query-field', 'policy.holders'],
        ['byJavaScript', 'reads-query-field', 'owner.pets'],
        ['byRejected', 'unresolved-read', 'owner.clock'],
        ['byRejectedJavaScript', 'unresolved-read', 'owner.jsClock'],
        ['hidden', 'unresolved-read', 'hiding.amount'],
        ['missing', 'unresolved-read', 'broken.gone'],
        ['both', 'unresolved-read', 'broken.gone'],
        ['bothInside', 'unresolved-read', 'owner.clock'],
      ]) {
        assert.deepEqual(
          computedOf(card, name)!.tainted as any,
          { reason, path },
          name,
        );
      }
      assert.deepEqual(computedOf(card, 'byComputed')!.reads, [
        'owner.petCount',
      ]);
      for (let name of [
        'inside',
        'policyCopy',
        'policyCopies',
        'asPolicy',
        'subAsPolicy',
        'nested',
        'elements',
        'wholePlain',
        'baseComputed',
        'asSlim',
        'policyAsSlim',
        'undeclared',
        'undeclaredOnLink',
        'byUndeclared',
        'pastPrimitive',
        'one',
      ]) {
        assert.strictEqual(computedOf(card, name)!.tainted, undefined, name);
      }
    });

    test('rejects a definition whose JavaScript reads a getter, a method or a plain property, or converts an undeclared name', async function (assert) {
      let files = {
        'result.gts': `
${CARD_API}
import { bxl, jq } from '@cardstack/bxl';
import { Deep } from './deep';
export class Window extends FieldDef {
  @field days = contains(StringField);
  get met() { return true; }
}
export class Result extends CardDef {
  static kinds = ['a'];
  @field name = contains(StringField);
  @field window = contains(Window);
  @field other = linksTo(() => Result);
  @field deep = linksTo(() => Deep);
  color = 'red';
  set tint(value) {}
  get label() { return 'Result'; }
  shout() { return 'RESULT'; }
}
export class Own extends Result {
  @field cardTitle = contains(StringField, { computeVia: function () { return this.label; } });
}
export class Overrides extends Own {
  get label() { return 'Override'; }
}
export class Declares extends Own {
  @field label = contains(StringField);
}
export class Hides extends Result {
  get name() { return 'hidden'; }
  @field shown = contains(StringField, { computeVia: function () { return this.name; } });
}
export class Property extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.color; } });
}
export class Contained extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.window?.met; } });
}
export class Linked extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.other?.window?.met; } });
}
export class Setter extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.tint ?? this.name; } });
}
export class Field extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.other?.name; } });
}
export class Authored extends Result {
  @field x = contains(StringField, { computeVia: bxl(jq\`.label // .name\`) });
}
export class Fallback extends Result {
  @field x = contains(StringField, { computeVia: function () { return \`\${this.window?.gone ?? this.name}\`; } });
}
export class Text extends Result {
  @field x = contains(StringField, { computeVia: function () { return \`t:\${this.gone}\`; } });
}
export class Inside extends Result {
  @field x = contains(StringField, { computeVia: function () { return String(this.window?.gone); } });
}
export class InHelper extends Result {
  @field x = contains(StringField, { computeVia: function () { return shout(this.gone); } });
}
export class Beside extends Result {
  @field x = contains(StringField, { computeVia: function () { return (this.gone ?? '') + this.name; } });
}
export class Returned extends Result {
  @field x = contains(StringField, { computeVia: function () { return this.gone; } });
}
function shout(value) { return \`\${value}!\`; }
export class ReadsRejected extends Result {
  @field x = contains(StringField, { computeVia: bxl(jq\`.deep.title\`) });
}
`,
        'deep.gts': `
${CARD_API}
export class Deep extends CardDef {
  get inner() { return 1; }
  @field title = contains(StringField, { computeVia: function () { return this.inner; } });
}
`,
      };
      let codes: Record<string, unknown> = {};
      for (let name of [
        'Own',
        'Overrides',
        'Declares',
        'Hides',
        'Property',
        'Contained',
        'Linked',
        'Setter',
        'Field',
        'Authored',
        'ReadsRejected',
        'Fallback',
        'Text',
        'Inside',
        'InHelper',
        'Beside',
        'Returned',
      ]) {
        codes[name] = reasonsOf(
          await resolveOne(files, 'result.gts', name),
        ).map(({ code, field }) => [code, field]);
      }
      assert.deepEqual(codes, {
        Own: [['reads-getter', 'cardTitle']],
        Overrides: [['reads-getter', 'cardTitle']],
        Declares: [],
        Hides: [['reads-getter', 'shown']],
        Property: [['reads-getter', 'x']],
        Contained: [['reads-getter', 'x']],
        Linked: [['reads-getter', 'x']],
        Setter: [],
        Field: [],
        Authored: [],
        ReadsRejected: [],
        Fallback: [],
        Text: [['converts-undeclared', 'x']],
        Inside: [['converts-undeclared', 'x']],
        InHelper: [['converts-undeclared', 'x']],
        Beside: [],
        Returned: [],
      });
      let own = await resolveOne(files, 'result.gts', 'Own');
      assert.strictEqual(computedOf(own, 'cardTitle'), undefined);
      assert.strictEqual(
        textAt(files['result.gts'], reasonsOf(own)[0]),
        'function () { return this.label; }',
      );
      let authored = await resolveOne(files, 'result.gts', 'Authored');
      assert.strictEqual(
        computedOf(authored, 'x')!.tainted,
        undefined,
        'a formula reads null for a getter in the browser too',
      );
      let reader = await resolveOne(files, 'result.gts', 'ReadsRejected');
      assert.deepEqual(computedOf(reader, 'x')!.tainted as any, {
        reason: 'unresolved-read',
        path: 'deep.title',
      });
    });

    test('rejects only the definitions with a link to something its module does not export', async function (assert) {
      let files = {
        'app.gts': `
${CARD_API}
export class Profile extends CardDef {}
`,
        'contact.gts': `
${CARD_API}
import { App } from './app';
export class Social extends FieldDef {
  @field handle = contains(StringField);
}
export class Contact extends CardDef {
  @field name = contains(StringField);
  @field social = contains(Social);
  @field app = linksTo(() => App, { searchable: true });
}
export class Lead extends Contact {}
export class Note extends CardDef {
  @field about = linksTo(() => Contact);
}
`,
        'eager.gts': `
${CARD_API}
import { App } from './app';
export class Eager extends CardDef {
  @field app = linksTo(App);
}
`,
      };
      let codes: Record<string, unknown> = {};
      for (let name of ['Social', 'Contact', 'Lead', 'Note']) {
        codes[name] = reasonsOf(
          await resolveOne(files, 'contact.gts', name),
        ).map(({ code, field, at }) => ({ code, field, at }));
      }
      assert.deepEqual(codes, {
        Social: [],
        Contact: [{ code: 'missing-export', field: 'app', at: undefined }],
        Lead: [
          {
            code: 'missing-export',
            field: 'app',
            at: { module: `${REALM}contact`, name: 'Contact' },
          },
        ],
        Note: [],
      });
      let contact = await resolveOne(files, 'contact.gts', 'Contact');
      assert.true('name' in contact.fields);
      assert.false('app' in contact.fields);
      assert.strictEqual(
        textAt(files['contact.gts'], reasonsOf(contact)[0]),
        '@field app = linksTo(() => App, { searchable: true });',
      );
      let { Eager } = await resolveAll(files, 'eager.gts');
      assert.deepEqual(
        Eager as any,
        {
          error: {
            module: `${REALM}app`,
            message: `${REALM}app does not export App`,
          },
        },
        'a type named without a thunk fails the module in the browser too',
      );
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
        ['Priority', 'Shape', 'Square', 'Status'],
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
      assert.deepEqual(
        fieldOf(shape, 'priority').fieldOrCard as any,
        { module: `${REALM}private-types`, name: 'Priority' },
        'an exported enumField is named by its export, wrapped or not',
      );
      assert.false(fieldOf(shape, 'start').isPrimitive);
      assert.deepEqual(shape.translation, { status: 'authored' });
      let status = await resolveOne(FIXTURE, 'private-types.gts', 'Status');
      assert.deepEqual(status.extends, [stringRef, fieldDefRef] as any);
    });

    test('reports what is wrong inside a private field type on the definition that uses it', async function (assert) {
      let source = `
${CARD_API}
class Inner extends FieldDef {
  @field total = contains(StringField, { computeVia: function () { return Date.now(); } });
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
            code: 'reads-clock',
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
      assert.strictEqual(textAt(source, reasons[0]), 'Date.now()');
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
  @field total = contains(StringField, { computeVia: () => Date.now() });
  @field name = contains(StringField, { computeVia: () => Math.random() });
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
          ['reads-clock', 'total'],
          ['reads-random', 'name'],
        ],
      );
      let child = await resolveOne(files, 'a.gts', 'Child');
      let parentRef = { module: rri(`${REALM}a`), name: 'Parent' };
      assert.deepEqual(
        reasonsOf(child).map(({ code, field, at }) => [code, field, at]),
        [
          ['non-literal-display-name', undefined, parentRef],
          ['reads-clock', 'total', parentRef],
        ],
        'what the child declares again is out of reach, but for a display name',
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

    test('names a type as its instances do, a field type and an inherited name included', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
export class Address extends FieldDef { static displayName = 'Address'; }
export class Home extends Address {}
export class Blank extends FieldDef {}
export class Plain extends CardDef {}
export class Bare extends BaseDef {}
`,
      };
      let names: Record<string, unknown> = {};
      for (let name of ['Address', 'Home', 'Blank', 'Plain', 'Bare']) {
        names[name] = (await resolveOne(files, 'a.gts', name)).typeName;
      }
      assert.deepEqual(names, {
        Address: 'Address',
        Home: 'Address',
        Blank: 'Field',
        Plain: 'Card',
        Bare: 'Base',
      });
    });

    test('names the capture that feeds the thumbnail, inherited ones included', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
export class Plain extends CardDef {}
export class Poster extends CardDef {
  static captures = { hero: { width: 1, height: 1, useAsThumbnail: true }, og: { width: 1, height: 1 } };
}
export class Inherits extends Poster { static captures = { extra: { width: 1, height: 1 } }; }
export class Clears extends Poster { static captures = { hero: { width: 1, height: 1 } }; }
export class Moves extends Poster {
  static captures = { hero: { width: 1, height: 1 }, og: { width: 1, height: 1, useAsThumbnail: true } };
}
export class Two extends Poster { static captures = { og: { width: 1, height: 1, useAsThumbnail: true } }; }
export class Unread extends Poster { static captures = shared; }
`,
      };
      let captures: Record<string, unknown> = {};
      for (let name of [
        'Plain',
        'Poster',
        'Inherits',
        'Clears',
        'Moves',
        'Two',
      ]) {
        captures[name] = (
          await resolveOne(files, 'a.gts', name)
        ).thumbnailCapture;
      }
      assert.deepEqual(captures, {
        Plain: undefined,
        Poster: 'hero',
        Inherits: 'hero',
        Clears: undefined,
        Moves: 'og',
        Two: undefined,
      });
      assert.deepEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Unread')).map(
          ({ code }) => code,
        ),
        ['non-literal-captures'],
      );
    });

    test('names the base realm class whose JavaScript computes a field', async function (assert) {
      let files = {
        'a.gts': `
${CARD_API}
export class Plain extends CardDef {}
export class Named extends Plain {
  @field name = contains(StringField);
  @field cardTitle = contains(StringField, {
    computeVia: function (this: Named) { return this.name; },
  });
}
`,
      };
      let computedBy = async (
        type: string,
        name: string,
      ): Promise<object | undefined> => {
        let { fields, fieldDefs } = await resolveOne(files, 'a.gts', type);
        return fieldDefs[fields[name]].computedBy;
      };
      assert.deepEqual(await computedBy('Plain', 'cardTitle'), cardDefRef);
      assert.deepEqual(
        await computedBy('Named', 'cardDescription'),
        cardDefRef,
      );
      assert.strictEqual(
        await computedBy('Named', 'cardTitle'),
        undefined,
        'a realm class computes this one',
      );
      assert.strictEqual(
        await computedBy('Plain', 'cardInfo'),
        undefined,
        'a stored field',
      );
    });

    test('rejects for a marker over a display name and an icon whatever is declared again', async function (assert) {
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
      assert.deepEqual(
        await codes('Both'),
        ['non-literal-display-name'],
        "`displayNames` still holds the ancestor's",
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

    test('rejects a definition whose operation names a field Node left out of another', async function (assert) {
      let files = {
        'factory.ts': `
import { FieldDef } from '@cardstack/base/card-api';
export function statusField() {
  return class Status extends FieldDef {};
}
`,
        'a.gts': `
${CARD_API}
import { operation } from '@cardstack/base/operations';
import { statusField } from './factory';
export const Status = statusField();
export class Visit extends CardDef {
  @field status = contains(Status);
  @field name = contains(StringField);
}
export class Trip extends CardDef {
  @field name = contains(StringField);
  @field url = contains(StringField, {
    computeVia: function () { return window.location.href; },
  });
}
export class Misspells extends CardDef {
  @operation static add = { base: 'create', of: Trip, fill: { nmae: 'x' } };
}
export class Books extends CardDef {
  @operation static book = { base: 'create', of: Visit, fill: { status: 'new' } };
}
export class Names extends CardDef {
  @operation static name = { base: 'create', of: Visit, fill: { name: 'Ann' } };
}
`,
      };
      let books = await resolveOne(files, 'a.gts', 'Books');
      assert.deepEqual(
        reasonsOf(books).map(({ code, at }) => ({ code, at })),
        [
          {
            code: 'non-reference-type',
            at: { module: rri(`${REALM}a`), name: 'Visit' },
          },
        ],
      );
      let names = await resolveOne(files, 'a.gts', 'Names');
      assert.notOk(names.operations!.name.invalid);
      assert.deepEqual(reasonsOf(names), []);
      let misspells = await resolveOne(files, 'a.gts', 'Misspells');
      assert.ok(misspells.operations!.add.invalid);
      assert.deepEqual(
        reasonsOf(misspells),
        [],
        'a field Node kept is no reason, whatever else it can’t do with it',
      );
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

    test('rejects an operation that code outside its declaration changes', async function (assert) {
      let change = 'Object.assign(Pet.rename, { nonGrantable: true })';
      let source = `
${CARD_API}
import { operation } from '@cardstack/base/operations';
export class Pet extends CardDef {
  @field name = contains(StringField);
  @operation static rename = { base: 'transform', set: { name: 'x' } };
}
export class Dog extends Pet {}
export class Cat extends Pet {
  @operation static rename = { base: 'transform', set: { name: 'y' } };
}
export class Food extends CardDef {}
${change};
`;
      let files = { 'a.gts': source };
      for (let [name, at] of [
        ['Pet', undefined],
        ['Dog', { module: `${REALM}a`, name: 'Pet' }],
      ] as const) {
        let reasons = reasonsOf(await resolveOne(files, 'a.gts', name));
        assert.deepEqual(
          reasons.map((r) => [r.code, r.at, textAt(source, r)]),
          [['operation-form', at, change]] as any,
          name,
        );
      }
      for (let name of ['Cat', 'Food']) {
        assert.deepEqual(
          reasonsOf(await resolveOne(files, 'a.gts', name)),
          [],
          `${name} doesn't have the operation`,
        );
      }
    });

    test('rejects what has an operation of another module that its own module changes', async function (assert) {
      let header = `
import { operation } from '@cardstack/base/operations';
import { Pet, Puma } from './pet';`;
      let throughThis = 'this.rename.nonGrantable = true';
      let byName = 'Object.assign(Pet.rename, { nonGrantable: true })';
      let files = {
        'a.gts': `${header}
export class Dog extends Pet { static { ${throughThis}; } }
export class Puppy extends Dog {}
export class Sibling extends Pet {}
export class Hound extends Dog {
  @operation static rename = { base: 'transform', set: { name: 'z' } };
}
export class Cougar extends Puma {}
`,
        'b.gts': `${header}
export class Cat extends Pet { static { this.cache.size = 1; } }
${byName};
`,
        'c.gts': `
import { Cat } from './b';
export class Kitten extends Cat {}`,
        'd.gts': `${header}
export class Fish extends Pet { static { this.cache.size = 1; } }`,
        'pet.gts': `
${CARD_API}
import { operation } from '@cardstack/base/operations';
export class Pet extends CardDef {
  @field name = contains(StringField);
  static cache = {};
  @operation static rename = { base: 'transform', set: { name: 'x' } };
}
export class Puma extends Pet {
  @operation static rename = { base: 'transform', set: { name: 'p' } };
}`,
      };
      let found: Record<string, unknown> = {};
      for (let [file, name] of [
        ['a.gts', 'Dog'],
        ['a.gts', 'Puppy'],
        ['a.gts', 'Sibling'],
        ['a.gts', 'Hound'],
        ['a.gts', 'Cougar'],
        ['b.gts', 'Cat'],
        ['c.gts', 'Kitten'],
        ['d.gts', 'Fish'],
        ['pet.gts', 'Pet'],
      ] as const) {
        let holder = name === 'Kitten' ? 'b.gts' : file;
        found[name] = reasonsOf(await resolveOne(files, file, name)).map(
          (r) => [r.code, r.at, textAt(files[holder], r)],
        );
      }
      assert.deepEqual(found, {
        Dog: [['operation-form', undefined, throughThis]],
        Puppy: [['operation-form', undefined, throughThis]],
        // It has the same object as Dog.
        Sibling: [['operation-form', undefined, throughThis]],
        Hound: [],
        Cougar: [],
        Cat: [['operation-form', undefined, byName]],
        Kitten: [
          ['operation-form', { module: `${REALM}b`, name: 'Cat' }, byName],
        ],
        Fish: [],
        Pet: [],
      });
    });

    test('blames the class whose operation is changed, not the one that holds the code', async function (assert) {
      let source = `
${CARD_API}
import { operation } from '@cardstack/base/operations';
export class Pet extends CardDef {
  @operation static rename = { base: 'transform', set: {} };
}
export class Dog extends Pet {
  static { super.rename.label = 'x'; }
  @operation static rename = { base: 'transform', set: {} };
}
`;
      let files = { 'a.gts': source };
      assert.strictEqual(
        reasonsOf(await resolveOne(files, 'a.gts', 'Pet')).length,
        1,
      );
      assert.deepEqual(reasonsOf(await resolveOne(files, 'a.gts', 'Dog')), []);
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
  @field total = contains(StringField, { computeVia: function () { return Date.now(); } });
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
      assert.strictEqual(textAt(parent, reason), 'Date.now()');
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

    test("gives an error for an icon a tab can't load, and the 404 icon for a boxel-icons module that doesn't exist", async function (assert) {
      let definitions = await resolveAll(
        {
          'cards.gts': `
${CARD_API}
import Gone from './gone';
import NoSuchIcon from '@cardstack/boxel-icons/no-such-icon';
import LongIcon from '@cardstack/boxel-icons/${'a'.repeat(300)}';
import { Named } from '@cardstack/boxel-icons/no-such-icon';
import { Misspelled } from '@cardstack/boxel-ui/icons';
import NotFound from '@cardstack/boxel-icons/error-404';
export class A extends CardDef { static icon = Gone; }
export class B extends CardDef { static icon = NoSuchIcon; }
export class C extends CardDef { static icon = LongIcon; }
export class D extends CardDef { static icon = Misspelled; }
export class E extends CardDef {}
export class F extends CardDef { static icon = Named; }
export class G extends CardDef { static icon = NotFound; }
`,
        },
        'cards.gts',
      );
      let errorModule = (name: string) => {
        let entry = definitions[name];
        return 'error' in entry ? entry.error.module : undefined;
      };
      let svg = (name: string) => {
        let entry = definitions[name];
        let icon = 'definition' in entry ? entry.definition.icon : undefined;
        return icon?.kind === 'literal' ? icon.svg : undefined;
      };
      assert.strictEqual(errorModule('A'), `${REALM}gone`);
      assert.strictEqual(errorModule('D'), '@cardstack/boxel-ui/icons');
      assert.strictEqual(errorModule('E'), undefined);
      let notFound = svg('G');
      assert.true(
        notFound?.includes('icon-tabler-error-404'),
        'the 404 icon reads as itself',
      );
      assert.strictEqual(
        svg('B'),
        notFound,
        'a missing module is the 404 icon',
      );
      assert.strictEqual(
        svg('C'),
        notFound,
        'so is one whose name is too long for a file',
      );
      let named = definitions['F'];
      assert.strictEqual(
        'definition' in named ? named.definition.icon?.kind : 'error',
        'pending',
        'a name it lacks is no error, and left to a render, since the 404 module exports only its default',
      );
    });

    test('rejects an export a factory builds, and what imports it, but not a call to an ordinary function', async function (assert) {
      let cards = `
${CARD_API}
import { statusField, label } from './status';
import * as status from './status';
export const TicketStatus = statusField(['open']);
export const Plain = label('x');
export const Namespaced = status.statusField(['closed']);
`;
      let files = {
        'cards.gts': cards,
        'status.gts': `
${CARD_API}
export function statusField(options: string[]) {
  return class Status extends StringField {
    static options = options;
  };
}
export function label(text: string) {
  return text;
}
`,
        'uses.gts': `
${CARD_API}
import { TicketStatus } from './cards';
export class Ticket extends CardDef {
  @field status = contains(TicketStatus);
}
export class Rush extends TicketStatus {}
`,
      };
      assert.deepEqual(
        Object.keys(await resolveAll(files, 'cards.gts')).sort(),
        ['Namespaced', 'TicketStatus'],
        'a call to a function that builds no class is not a definition',
      );
      let reasons = async (file: string, name: string) =>
        reasonsOf(await resolveOne(files, file, name)).map((r) => ({
          code: r.code as string,
          field: r.field,
          module: r.module as string,
          text: textAt(cards, r),
        }));
      let built = {
        code: 'class-factory',
        module: `${REALM}cards`,
        text: "TicketStatus = statusField(['open'])",
      };
      assert.deepEqual(await reasons('cards.gts', 'TicketStatus'), [
        { ...built, field: undefined },
      ]);
      assert.deepEqual(await reasons('cards.gts', 'Namespaced'), [
        {
          ...built,
          field: undefined,
          text: "Namespaced = status.statusField(['closed'])",
        },
      ]);
      assert.deepEqual(
        await reasons('uses.gts', 'Ticket'),
        [{ ...built, field: 'status' }],
        'a field whose type it is',
      );
      assert.deepEqual(
        await reasons('uses.gts', 'Rush'),
        [{ ...built, field: undefined }],
        'a class that extends it',
      );
    });

    test('rejects a member whose field decorator a realm module re-exports, unless a nearer class declares it', async function (assert) {
      let files = {
        'cards.gts': `
${CARD_API}
import GlimmerComponent from '@glimmer/component';
import { field as f, contains as has } from './helpers';
export class Lost extends CardDef { @f label = contains(StringField); }
export class Kept extends Lost { @field label = contains(StringField); }
export class Called extends CardDef { @field label = has(StringField); }
export class Form extends GlimmerComponent { @f email = ''; }
`,
        'helpers.gts': `export { field, contains } from '@cardstack/base/card-api';`,
      };
      assert.deepEqual(
        Object.keys(await resolveAll(files, 'cards.gts')).sort(),
        ['Called', 'Kept', 'Lost'],
        "a class on a package's is no definition",
      );
      let codes = async (name: string) =>
        reasonsOf(await resolveOne(files, 'cards.gts', name)).map(
          ({ code }) => code,
        );
      assert.deepEqual(await codes('Lost'), ['platform-name-not-imported']);
      assert.deepEqual(
        await codes('Kept'),
        [],
        'its own label replaces the one the parser could not read',
      );
      assert.deepEqual(
        await codes('Called'),
        ['platform-name-not-imported'],
        'a field call a realm module re-exports names the import too',
      );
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
        await readModule(`${REALM}cards.gts`, files['cards.gts']),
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
        let source = await repoModule(
          baseRealmRRI + trimExecutableExtension(file),
        );
        let result = await resolveModuleDefinitions(
          source as ModuleSource,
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
    let missingExport: Record<string, string> = {
      'app.gts': `${CARD_API}\nexport class Profile extends CardDef {}\n`,
      'contact.gts': `
${CARD_API}
import { App } from './app';
export class Social extends FieldDef { @field handle = contains(StringField); }
export class Contact extends CardDef { @field app = linksTo(() => App); }
export class Lead extends Contact {}
export class Note extends CardDef { @field about = linksTo(() => Contact); }
`,
    };

    setupPermissionedRealmCached(hooks, {
      realmURL: new URL(realmURL),
      permissions: { '*': ['read'] },
      fileSystem: {
        ...FIXTURE,
        ...ICON_FIXTURE,
        ...missingExport,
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
      rows = rows.filter(
        ({ url }) => !(url.slice(realmURL.length) in missingExport),
      );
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
              displayNames: _displayNames,
              typeName: _typeName,
              otherMembers: _otherMembers,
              serializerName: _serializerName,
              icon: _icon,
              thumbnailCapture: _thumbnailCapture,
              route: _route,
              translation: _translation,
              helpers: _helpers,
              ...definition
            } = entry.definition;
            // Without their formulas, more fields can share a `fieldDefs`
            // entry.
            let fields = Object.entries(definition.fields).map(
              ([field, id]): [string, FieldDefinition] => {
                let {
                  computed: _computed,
                  computedBy: _computedBy,
                  ...fieldDefinition
                } = definition.fieldDefs[id];
                return [field, fieldDefinition];
              },
            );
            return [name, { ...definition, ...internFieldDefinitions(fields) }];
          }),
        );
        assert.deepEqual(JSON.parse(JSON.stringify(node)), tab, file);
      }
    });

    test('a link to something its module does not export fails only the definitions with the link', async function (assert) {
      let [row] = (await dbAdapter.execute(
        `SELECT definitions, error_doc FROM modules WHERE url = $1 AND builder = 'tab'`,
        { bind: [`${realmURL}contact.gts`] },
      )) as unknown as {
        definitions: Record<string, ModuleDefinitionResult | ErrorEntry>;
        error_doc: unknown;
      }[];
      assert.strictEqual(row.error_doc, null);
      let tab = Object.entries(row.definitions).map(([key, { type }]) => [
        key.slice(key.lastIndexOf('/') + 1),
        type === 'definition',
      ]);
      let node = await resolveFile(realmURL, missingExport, 'contact.gts');
      if ('error' in node) {
        throw new Error(node.error.message);
      }
      let builds = Object.entries(node.definitions).map(([name, entry]) => [
        name,
        !('error' in entry) &&
          entry.definition.translation.status !== 'rejected',
      ]);
      assert.deepEqual(Object.fromEntries(tab), {
        Contact: false,
        Lead: false,
        Note: true,
        Social: true,
      });
      assert.deepEqual(Object.fromEntries(builds), Object.fromEntries(tab));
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
          (await context.lookupModule(rri(module))) as ModuleSource,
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
