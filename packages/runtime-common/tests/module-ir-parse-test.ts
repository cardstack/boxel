import { computeContentHash } from '../content-hash.ts';
import type { SharedTests } from '../helpers/index.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import { isPastLimit } from '../syntax-nesting.ts';
import type {
  ClassIR,
  FieldIR,
  ModuleIR,
  Ref,
  Span,
  Unread,
  UnreadReason,
} from '../module-ir/types.ts';
import { baseRealmAliasURL as BASE_URL } from '../realm-prefixes.ts';
import { unreadReasons } from '../module-ir/types.ts';

// The span of the first occurrence of `text` in `source` (after `from`), in
// UTF-16 offsets, worked out from the source rather than from the parser.
function at(source: string, text: string, from = ''): Span {
  let start = source.indexOf(text, from ? source.indexOf(from) : 0);
  if (start === -1) {
    throw new Error(`fixture does not contain ${JSON.stringify(text)}`);
  }
  return { start, end: start + text.length };
}

function unread(reason: UnreadReason, span: Span): Unread {
  return { kind: 'unread', reason, span };
}

type Members = Partial<
  Pick<
    ClassIR,
    | 'icon'
    | 'fields'
    | 'operations'
    | 'primitive'
    | 'serializerName'
    | 'overrides'
  >
>;

// A ClassIR in the key order of the format, with the member-level lists empty
// unless given.
function cls(
  head: Pick<ClassIR, 'local' | 'form' | 'extends'> &
    Partial<Pick<ClassIR, 'exportedAs' | 'displayName'>>,
  span: Span,
  members: Members = {},
): ClassIR {
  return {
    ...head,
    ...(members.icon ? { icon: members.icon } : {}),
    fields: members.fields ?? [],
    operations: members.operations ?? [],
    ...(members.primitive ? { primitive: members.primitive } : {}),
    ...(members.serializerName !== undefined
      ? { serializerName: members.serializerName }
      : {}),
    overrides: members.overrides ?? [],
    span,
  };
}

// A FieldIR in the key order of the format.
function fieldIR(
  name: string,
  call: FieldIR['call'],
  type: FieldIR['type'],
  span: Span,
  rest: Partial<Pick<FieldIR, 'thunk' | 'options' | 'unknownOptions'>> = {},
): FieldIR {
  return {
    name,
    call,
    type,
    thunk: rest.thunk ?? false,
    options: rest.options ?? {},
    unknownOptions: rest.unknownOptions ?? [],
    span,
  };
}

function moduleIR(
  moduleURL: string,
  source: string,
  rest: Partial<ModuleIR>,
): ModuleIR {
  return {
    moduleURL,
    contentHash: computeContentHash(source),
    imports: rest.imports ?? [],
    exports: rest.exports ?? [],
    // What each import and re-export names, for a module with no template.
    loads: rest.loads ?? [
      ...new Set([
        ...(rest.imports ?? []).map(({ specifier }) => specifier),
        ...(rest.exports ?? []).flatMap((entry) =>
          'from' in entry ? [entry.from.specifier] : [],
        ),
      ]),
    ],
    classes: rest.classes ?? [],
    helpers: rest.helpers ?? [],
    built: rest.built ?? [],
    factories: rest.factories ?? [],
    icons: rest.icons ?? {},
    unread: rest.unread ?? [],
    ...(rest.parseError ? { parseError: rest.parseError } : {}),
  };
}

// Compares serialized IR, so a difference in key order fails as well as a
// difference in content: the IR is promised byte for byte.
function assertIR(assert: Assert, actual: ModuleIR, expected: ModuleIR) {
  assert.strictEqual(
    JSON.stringify(actual, null, 2),
    JSON.stringify(expected, null, 2),
  );
}

// The three examples of the Module IR format document. The ticket example is
// verbatim except that it decorates with \`@base.field\`: the document's
// \`@field\` is imported nowhere in that module, so by the import rule it
// isn't the platform's decorator, and no field would be read.
const INVOICE = `// invoice.gts
import { CardDef, field, contains, linksTo } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import { bxl } from '@cardstack/bxl';
import { Customer } from './customer';
import { netOf } from './money';

const InvoiceIcon = <template><svg viewBox="0 0 24 24" ...attributes><path d="M4 4h16v16H4z"/></svg></template>;

export class Invoice extends CardDef {
  static displayName = 'Invoice';
  static icon = InvoiceIcon;
  @field subtotal = contains(NumberField);
  @field discountPercent = contains(NumberField);
  @field customer = linksTo(() => Customer, { searchable: 'name' });
  @field total = contains(NumberField, {
    computeVia: bxl.with({ netOf })\`netOf(Subtotal; "Discount Percent")\`,
  });
}
`;

const MONEY = `// money.gts
import { fx } from '@cardstack/bxl';
export const netOf = fx\`def netOf(amount; pct): amount - amount * pct / 100;\`;
`;

const TICKET = `import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';
import StringField from '@cardstack/base/string';
import * as base from '@cardstack/base/card-api';
import { Timestamped } from './mixins';

export const Status = markDefinition(enumField(StringField, { options: ['open', 'closed'] }));

export class Ticket extends Timestamped(base.CardDef) {
  @base.field status = base.contains(Status);
  @base.field age = base.contains(StringField, { computeVia: function () { return ago(this.created); } });
}
`;

const CARD_API = '@cardstack/base/card-api';
const NUMBER_FIELD: Ref = {
  kind: 'import',
  specifier: '@cardstack/base/number',
  imported: 'default',
};
const CARD_DEF: Ref = {
  kind: 'import',
  specifier: CARD_API,
  imported: 'CardDef',
};

const FIXTURE_IMPORTS = `import { CardDef, field, contains, formatQuery } from '@cardstack/base/card-api';
import { fieldSerializer } from '@cardstack/runtime-common';
import { operation } from '@cardstack/base/operations';
import { bxl, fx, expression } from '@cardstack/bxl';
import { markDefinition } from '@cardstack/base/mark-definition';
import StringField from '@cardstack/base/string';
import { Mixin, makeField, helpers, someName } from './elsewhere';`;

// One module for each unread reason, giving exactly that marker at the first
// occurrence of \`at\` (after \`after\`, when given). Typed by the reason list,
// and checked against it by a test, so a new reason can't land without one.
const UNREAD_FIXTURES: Record<
  UnreadReason,
  { source: string; at: string; after?: string }
> = {
  'non-literal-extends': {
    source: 'export class A extends Mixin(CardDef) {}',
    at: 'Mixin(CardDef)',
  },
  'class-factory': {
    source: 'export const S = markDefinition(makeField());',
    at: 'makeField()',
  },
  'field-initializer': {
    source: 'export class A extends CardDef { @field name = makeField(); }',
    at: 'makeField()',
    after: '@field',
  },
  'non-reference-type': {
    source:
      'export class A extends CardDef { @field name = contains(() => StringField); }',
    at: '() => StringField',
  },
  'js-compute': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { computeVia: () => 1 }); }',
    at: '() => 1',
  },
  'bxl-interpolation': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { computeVia: bxl`Name ${someName}` }); }',
    at: 'bxl`Name ${someName}`',
  },
  'bxl-string-form': {
    source:
      "export class A extends CardDef { @field name = contains(StringField, { computeVia: expression('Name') }); }",
    at: "expression('Name')",
  },
  'with-not-literal': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { computeVia: bxl.with(helpers)`f(Name)` }); }',
    at: 'helpers',
    after: 'bxl.with',
  },
  'options-not-literal': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { ...someName }); }',
    at: '{ ...someName }',
  },
  'unknown-option': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { required: true }); }',
    at: 'required: true',
  },
  'non-literal-option': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { description: someName }); }',
    at: 'description: someName',
  },
  'non-literal-display-name': {
    source: 'export class A extends CardDef { static displayName = someName; }',
    at: 'someName',
    after: 'displayName',
  },
  'non-literal-icon': {
    source: "export class A extends CardDef { static icon = '<svg></svg>'; }",
    at: "static icon = '<svg></svg>';",
  },
  'non-literal-captures': {
    source: 'export class A extends CardDef { static captures = someName; }',
    at: 'static captures = someName;',
  },
  'serializer-override': {
    source:
      'export class A extends CardDef { static [formatQuery](v) { return v; } }',
    at: 'static [formatQuery](v) { return v; }',
  },
  'non-literal-serializer': {
    source:
      'export class A extends CardDef { static [fieldSerializer] = someName; }',
    at: 'static [fieldSerializer] = someName;',
  },
  'operation-form': {
    source:
      "export class A extends CardDef { @operation static op = { base: 'transform', set: makeField() }; }",
    at: 'makeField()',
  },
  'platform-name-not-static': {
    source: 'const has = contains;',
    at: 'contains',
    after: 'const has',
  },
  'platform-name-not-imported': {
    source:
      "import { field as f } from './shared';\nexport class A extends CardDef { @f name = contains(StringField); }",
    at: '@f',
  },
  'compiled-decorator': {
    source:
      'export class A extends CardDef { static { dt7948.g(this.prototype, "name", [field], function () { return contains(StringField); }); } }',
    at: 'dt7948.g(this.prototype, "name", [field], function () { return contains(StringField); })',
  },
  'bxl-options': {
    source:
      'export class A extends CardDef { @field name = contains(StringField, { computeVia: bxl(fx`1`, { as: StringField, extra: 1 }) }); }',
    at: '{ as: StringField, extra: 1 }',
  },
};

const tests = Object.freeze({
  'reads the format document’s card example': async (assert) => {
    let url = 'https://realm/invoice.gts';
    assertIR(
      assert,
      await parseModuleIR(url, INVOICE),
      moduleIR(url, INVOICE, {
        imports: [
          { local: 'CardDef', specifier: CARD_API, imported: 'CardDef' },
          { local: 'field', specifier: CARD_API, imported: 'field' },
          { local: 'contains', specifier: CARD_API, imported: 'contains' },
          { local: 'linksTo', specifier: CARD_API, imported: 'linksTo' },
          {
            local: 'NumberField',
            specifier: '@cardstack/base/number',
            imported: 'default',
          },
          { local: 'bxl', specifier: '@cardstack/bxl', imported: 'bxl' },
          { local: 'Customer', specifier: './customer', imported: 'Customer' },
          { local: 'netOf', specifier: './money', imported: 'netOf' },
        ],
        exports: [{ exported: 'Invoice', local: 'Invoice' }],
        loads: [
          CARD_API,
          '@cardstack/base/number',
          '@cardstack/bxl',
          './customer',
          './money',
          '@ember/component',
          '@ember/template-factory',
          '@ember/component/template-only',
        ],
        classes: [
          cls(
            {
              local: 'Invoice',
              form: 'class',
              exportedAs: 'Invoice',
              extends: CARD_DEF,
              displayName: 'Invoice',
            },
            {
              start: INVOICE.indexOf('class Invoice'),
              end: INVOICE.lastIndexOf('}') + 1,
            },
            {
              icon: { local: 'InvoiceIcon' },
              fields: [
                fieldIR(
                  'subtotal',
                  'contains',
                  NUMBER_FIELD,
                  at(INVOICE, '@field subtotal = contains(NumberField);'),
                ),
                fieldIR(
                  'discountPercent',
                  'contains',
                  NUMBER_FIELD,
                  at(
                    INVOICE,
                    '@field discountPercent = contains(NumberField);',
                  ),
                ),
                fieldIR(
                  'customer',
                  'linksTo',
                  {
                    kind: 'import',
                    specifier: './customer',
                    imported: 'Customer',
                  },
                  at(
                    INVOICE,
                    "@field customer = linksTo(() => Customer, { searchable: 'name' });",
                  ),
                  { thunk: true, options: { searchable: 'name' } },
                ),
                fieldIR(
                  'total',
                  'contains',
                  NUMBER_FIELD,
                  {
                    start: INVOICE.indexOf('@field total'),
                    end:
                      INVOICE.indexOf('});', INVOICE.indexOf('@field total')) +
                      3,
                  },
                  {
                    options: {
                      computeVia: {
                        mode: 'tag',
                        source: 'netOf(Subtotal; "Discount Percent")',
                        with: {
                          netOf: {
                            kind: 'import',
                            specifier: './money',
                            imported: 'netOf',
                          },
                        },
                        span: at(
                          INVOICE,
                          'bxl.with({ netOf })`netOf(Subtotal; "Discount Percent")`',
                        ),
                      },
                    },
                  },
                ),
              ],
            },
          ),
        ],
        icons: {
          InvoiceIcon:
            '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>',
        },
      }),
    );
  },

  'reads the format document’s helper module example': async (assert) => {
    let url = 'https://realm/money.gts';
    assertIR(
      assert,
      await parseModuleIR(url, MONEY),
      moduleIR(url, MONEY, {
        imports: [{ local: 'fx', specifier: '@cardstack/bxl', imported: 'fx' }],
        exports: [{ exported: 'netOf', local: 'netOf' }],
        helpers: [
          {
            exported: 'netOf',
            defName: 'netOf',
            mode: 'fx',
            source: 'def netOf(amount; pct): amount - amount * pct / 100;',
            span: at(
              MONEY,
              'fx`def netOf(amount; pct): amount - amount * pct / 100;`',
            ),
          },
        ],
      }),
    );
  },

  'reads the def of a literal after blank and comment lines, and a long run of them without one':
    async (assert) => {
      let blank = '\n'.repeat(10_000);
      let source = `import { jq } from '@cardstack/bxl';
export const doubled = jq\`
  # Twice the number.

  # Used by def total.
  def doubled(n): n * 2;\`;
export const total = jq\`${blank}.price\`;`;
      let { helpers } = await parseModuleIR('https://realm/money.gts', source);
      assert.deepEqual(
        helpers.map(({ exported, defName }) => [exported, defName]),
        [['doubled', 'doubled']],
      );
    },

  'reads the format document’s factory and namespace example': async (
    assert,
  ) => {
    let url = 'https://realm/ticket.gts';
    let extendsSpan = at(TICKET, 'Timestamped(base.CardDef)', 'class Ticket');
    let computeSpan = at(TICKET, 'function () { return ago(this.created); }');
    assertIR(
      assert,
      await parseModuleIR(url, TICKET),
      moduleIR(url, TICKET, {
        imports: [
          {
            local: 'enumField',
            specifier: '@cardstack/base/enum',
            imported: 'default',
          },
          {
            local: 'markDefinition',
            specifier: '@cardstack/base/mark-definition',
            imported: 'markDefinition',
          },
          {
            local: 'StringField',
            specifier: '@cardstack/base/string',
            imported: 'default',
          },
          { local: 'base', specifier: CARD_API, imported: '*' },
          {
            local: 'Timestamped',
            specifier: './mixins',
            imported: 'Timestamped',
          },
        ],
        exports: [
          { exported: 'Status', local: 'Status' },
          { exported: 'Ticket', local: 'Ticket' },
        ],
        classes: [
          cls(
            {
              local: 'Status',
              form: 'enumField',
              exportedAs: 'Status',
              extends: {
                kind: 'import',
                specifier: '@cardstack/base/string',
                imported: 'default',
              },
            },
            at(
              TICKET,
              "Status = markDefinition(enumField(StringField, { options: ['open', 'closed'] }))",
            ),
          ),
          cls(
            {
              local: 'Ticket',
              form: 'class',
              exportedAs: 'Ticket',
              extends: unread('non-literal-extends', extendsSpan),
            },
            {
              start: TICKET.indexOf('class Ticket'),
              end: TICKET.lastIndexOf('}') + 1,
            },
            {
              fields: [
                fieldIR(
                  'status',
                  'contains',
                  { kind: 'local', name: 'Status' },
                  at(TICKET, '@base.field status = base.contains(Status);'),
                ),
                fieldIR(
                  'age',
                  'contains',
                  {
                    kind: 'import',
                    specifier: '@cardstack/base/string',
                    imported: 'default',
                  },
                  {
                    start: TICKET.indexOf('@base.field age'),
                    end:
                      TICKET.indexOf('});', TICKET.indexOf('@base.field age')) +
                      3,
                  },
                  {
                    options: { computeVia: unread('js-compute', computeSpan) },
                  },
                ),
              ],
            },
          ),
        ],
        unread: [
          unread('non-literal-extends', extendsSpan),
          unread('js-compute', computeSpan),
        ],
      }),
    );
  },

  'recognizes aliased platform imports by their binding': async (assert) => {
    let source = `import { CardDef as Base } from '@cardstack/base/card-api';
import makeEnum from '@cardstack/base/enum';
import { markDefinition as md } from '@cardstack/base/mark-definition';
import StringField from '${BASE_URL}string';

export class Note extends Base {}
export const Tone = md(makeEnum(StringField, { displayName: 'Tone', options: [] }));
export const Plain = makeEnum(StringField, { options: [] });
`;
    let ir = await parseModuleIR('https://realm/note.gts', source);
    assert.deepEqual(ir.imports[0], {
      local: 'Base',
      specifier: CARD_API,
      imported: 'CardDef',
    });
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.form, c.extends, c.displayName]),
      [
        ['Note', 'class', CARD_DEF, undefined],
        [
          'Tone',
          'enumField',
          {
            kind: 'import',
            specifier: `${BASE_URL}string`,
            imported: 'default',
          },
          'Tone',
        ],
        [
          'Plain',
          'enumField',
          {
            kind: 'import',
            specifier: `${BASE_URL}string`,
            imported: 'default',
          },
          undefined,
        ],
      ],
    );
  },

  'reads enumField under both base realm spellings, markDefinition only under the prefix':
    async (assert) => {
      let source = `import enumField from '${BASE_URL}enum.gts';
import { markDefinition } from '${BASE_URL}mark-definition';
import StringField from '@cardstack/base/string';

export const Bare = enumField(StringField, {});
export const Wrapped = markDefinition(enumField(StringField, {}));
`;
      let ir = await parseModuleIR('https://realm/spellings.gts', source);
      // Under the URL spelling markDefinition is an ordinary call, so the
      // export it wraps is not read; the bare enumField still is.
      assert.deepEqual(
        ir.classes.map((c) => [c.local, c.form]),
        [['Bare', 'enumField']],
      );
      assert.deepEqual(ir.unread, []);

      // The compiler refuses markDefinition from a spelling with an
      // extension, so the parser doesn't recognize it there either.
      ir = await parseModuleIR(
        'https://realm/extension.gts',
        `import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition.ts';
import StringField from '@cardstack/base/string';
export const Wrapped = markDefinition(enumField(StringField, {}));
`,
      );
      assert.deepEqual(ir.classes, []);
    },

  'records exported calls and the functions that build a class': async (
    assert,
  ) => {
    let source = `import { FieldDef } from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { statusField } from './status';
import * as fields from './fields';
import GlimmerComponent from '@glimmer/component';
import { markDefinition } from '@cardstack/base/mark-definition';

export function tierField(options: string[]) {
  return class TierField extends FieldDef {
    static options = options;
  };
}
const kindField = (options: string[]) =>
  enumField(StringField, { options });
function plain() {
  class Inner {}
  return new Inner();
}
function namedField() {
  class Named extends FieldDef {}
  return Named;
}
function createStore() {
  class NotFound extends Error {}
  return { NotFound };
}
const makeModal = () => class Modal extends GlimmerComponent {};
const makeError = () => class extends Error {};
function boundEnum() {
  const E = enumField(StringField, { options: [] });
  return E;
}
function castClass() {
  const S = class extends FieldDef {} as typeof FieldDef;
  return S;
}
function either(x: boolean) {
  return x ? class A extends FieldDef {} : class B extends FieldDef {};
}
function marked() {
  return markDefinition(class S extends FieldDef {});
}
function looped() {
  const a: any = b;
  const b: any = a;
  return a;
}
export const Tier = tierField(['gold']);
export const Kind = (kindField(['a']) as typeof FieldDef);
export const Status = statusField({ options: [] });
const Size = fields.sizeField();
export { Size };
export default plain();
const Private = tierField(['hidden']);
export const value = globalThis.compute();
`;
    let ir = await parseModuleIR('https://realm/factories.gts', source);
    assert.deepEqual(
      ir.factories,
      [
        'tierField',
        'kindField',
        'namedField',
        'boundEnum',
        'castClass',
        'either',
        'marked',
      ],
      "a class a function only declares, or builds on a package's or a global, isn't one",
    );
    assert.deepEqual(
      ir.built.map(({ local, callee, span }) => [
        local,
        callee,
        source.slice(span.start, span.end),
      ]),
      [
        [
          'Tier',
          { kind: 'local', name: 'tierField' },
          "Tier = tierField(['gold'])",
        ],
        [
          'Kind',
          { kind: 'local', name: 'kindField' },
          "Kind = (kindField(['a']) as typeof FieldDef)",
        ],
        [
          'Status',
          { kind: 'import', specifier: './status', imported: 'statusField' },
          'Status = statusField({ options: [] })',
        ],
        [
          'Size',
          { kind: 'namespace', specifier: './fields', member: 'sizeField' },
          'Size = fields.sizeField()',
        ],
        ['default', { kind: 'local', name: 'plain' }, 'plain()'],
      ],
      'a binding no export holds, and a call to a global, are left out',
    );
    assert.deepEqual(ir.classes, [], 'none is read as a class');
    assert.deepEqual(
      ir.unread.map(({ reason }) => reason),
      ['platform-name-not-static', 'platform-name-not-static'],
      'none has a marker but the enumField calls in two functions',
    );
  },

  'reads extends through a namespace import': async (assert) => {
    let source = `import * as api from '${BASE_URL}card-api';
import * as shared from './shared';
const local = { Base: api.CardDef };

export class A extends api.FieldDef {}
export class B extends shared.Person {}
export class C extends local.Base {}
export class D extends api {}
`;
    let ir = await parseModuleIR('https://realm/ns.gts', source);
    assert.deepEqual(
      ir.classes.map((c) => c.extends),
      [
        {
          kind: 'namespace',
          specifier: `${BASE_URL}card-api`,
          member: 'FieldDef',
        },
        { kind: 'namespace', specifier: './shared', member: 'Person' },
        unread('non-literal-extends', at(source, 'local.Base', 'class C')),
        unread('non-literal-extends', at(source, 'api', 'class D')),
      ],
    );
  },

  'does not recognize a local binding that only shares a platform name': async (
    assert,
  ) => {
    let source = `import { markDefinition } from '@cardstack/base/mark-definition';
import StringField from '@cardstack/base/string';
import { CardDef } from './my-card-api';

function enumField(base, config) { return base; }

export const Quiet = enumField(StringField, { options: [] });
export const Loud = markDefinition(enumField(StringField, { options: [] }));
export class Mine extends CardDef {}
`;
    let ir = await parseModuleIR('https://realm/local.gts', source);
    let factorySpan = at(source, 'enumField(StringField', 'Loud');
    factorySpan.end = source.indexOf('));', factorySpan.start) + 1;
    // A local `enumField` builds nothing the parser reads: unwrapped it is
    // passed over, and inside markDefinition it is a class factory.
    assert.deepEqual(ir.classes, [
      cls(
        {
          local: 'Loud',
          form: 'class',
          exportedAs: 'Loud',
          extends: unread('class-factory', factorySpan),
        },
        at(
          source,
          'Loud = markDefinition(enumField(StringField, { options: [] }))',
        ),
      ),
      cls(
        {
          local: 'Mine',
          form: 'class',
          exportedAs: 'Mine',
          extends: {
            kind: 'import',
            specifier: './my-card-api',
            imported: 'CardDef',
          },
        },
        at(source, 'class Mine extends CardDef {}'),
      ),
    ]);
  },

  'marks a class built by any other function as class-factory': async (
    assert,
  ) => {
    let source = `import { markDefinition } from '@cardstack/base/mark-definition';
import { statusField } from '@cardstack/catalog/fields/status';

export const Status = markDefinition(statusField({ options: ['open'] }));
export default markDefinition(statusField({ options: ['a'] }));
const helper = statusField({ options: [] });
`;
    let ir = await parseModuleIR('https://realm/factory.gts', source);
    let first = at(source, "statusField({ options: ['open'] })");
    let second = at(source, "statusField({ options: ['a'] })");
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.form, c.extends, c.span]),
      [
        [
          'Status',
          'class',
          unread('class-factory', first),
          at(
            source,
            "Status = markDefinition(statusField({ options: ['open'] }))",
          ),
        ],
        [
          'default',
          'class',
          unread('class-factory', second),
          at(source, "markDefinition(statusField({ options: ['a'] }))"),
        ],
      ],
    );
    assert.deepEqual(ir.unread, [
      unread('class-factory', first),
      unread('class-factory', second),
    ]);
    assert.deepEqual(ir.exports, [
      { exported: 'Status', local: 'Status' },
      { exported: 'default', local: 'default' },
    ]);
  },

  'marks an extends that is not a reference as non-literal-extends': async (
    assert,
  ) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { Mixin } from './mixin';

class Private extends Mixin(CardDef) {}
export class Expr extends (class extends CardDef {}) {}
export class Computed extends globalThis['CardDef'] {}
export const E = enumField(pick(), {});
`;
    let ir = await parseModuleIR('https://realm/extends.gts', source);
    let expected: [string, Span][] = [
      ['Private', at(source, 'Mixin(CardDef)')],
      ['Expr', at(source, 'class extends CardDef {}')],
      ['Computed', at(source, "globalThis['CardDef']")],
      ['E', at(source, 'pick()')],
    ];
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.extends]),
      expected.map(([local, span]) => [
        local,
        unread('non-literal-extends', span),
      ]),
    );
    assert.strictEqual(ir.unread.length, 4);
    // The class expression's own span is taken with its parentheses left out.
    assert.strictEqual(
      source.slice(ir.unread[1].span.start, ir.unread[1].span.end),
      'class extends CardDef {}',
    );
  },

  'reads an enumField written as a field type as a class private to the module':
    async (assert) => {
      let source = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';
import StringField from '@cardstack/base/string';
import { makeField } from './elsewhere';

const Dot = <template><svg ...attributes></svg></template>;
export class Ticket extends CardDef {
  @field kind = contains(enumField(StringField, { displayName: 'Kind', icon: Dot, options: ['a'] }));
  @field tone = contains(markDefinition(enumField(StringField, { options: ['b'] })));
  @field other = contains(makeField(StringField));
}
`;
      let ir = await parseModuleIR('https://realm/ticket.gts', source);
      let stringField: Ref = {
        kind: 'import',
        specifier: '@cardstack/base/string',
        imported: 'default',
      };
      // The owner first, then each inline class in source order; none is
      // exported.
      assert.deepEqual(
        ir.classes.map((c) => [c.local, c.form, c.extends, c.span]),
        [
          [
            'Ticket',
            'class',
            CARD_DEF,
            {
              start: source.indexOf('class Ticket'),
              end: source.lastIndexOf('}') + 1,
            },
          ],
          [
            'Ticket.kind',
            'enumField',
            stringField,
            at(
              source,
              "enumField(StringField, { displayName: 'Kind', icon: Dot, options: ['a'] })",
            ),
          ],
          [
            'Ticket.tone',
            'enumField',
            stringField,
            at(
              source,
              "markDefinition(enumField(StringField, { options: ['b'] }))",
            ),
          ],
        ],
      );
      assert.strictEqual(ir.classes[1].displayName, 'Kind');
      assert.deepEqual(ir.classes[1].icon, { local: 'Dot' });
      assert.deepEqual(ir.icons, { Dot: '<svg></svg>' });
      assert.deepEqual(ir.exports, [{ exported: 'Ticket', local: 'Ticket' }]);
      assert.deepEqual(
        ir.classes[0].fields.map((f) => [f.name, f.type]),
        [
          ['kind', { kind: 'local', name: 'Ticket.kind' }],
          ['tone', { kind: 'local', name: 'Ticket.tone' }],
          [
            'other',
            unread('non-reference-type', at(source, 'makeField(StringField)')),
          ],
        ],
      );
      // Only the other call is unread: an enumField inside a field's type is
      // a static use, not platform-name-not-static.
      assert.deepEqual(ir.unread, [
        unread('non-reference-type', at(source, 'makeField(StringField)')),
      ]);
    },

  'reads exports, aliases and re-exports': async (assert) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
import type { Thing } from './thing';
export type { Thing };
export interface Shape { x: number }
class A extends CardDef {}
class B extends CardDef {}
export { A, B as Bee };
export { Person as People, default as Main } from './person';
export * from './everything';
export * as tools from './tools';
export const [first, { second }] = [1, { second: 2 }];
export function helper() {}
export default A;
`;
    let ir = await parseModuleIR('https://realm/exports.ts', source);
    assert.deepEqual(ir.imports, [
      { local: 'CardDef', specifier: CARD_API, imported: 'CardDef' },
    ]);
    assert.deepEqual(ir.exports, [
      { exported: 'A', local: 'A' },
      { exported: 'Bee', local: 'B' },
      {
        exported: 'People',
        from: { specifier: './person', imported: 'Person' },
      },
      {
        exported: 'Main',
        from: { specifier: './person', imported: 'default' },
      },
      { exported: '*', from: { specifier: './everything', imported: '*' } },
      { exported: 'tools', from: { specifier: './tools', imported: '*' } },
      { exported: 'first', local: 'first' },
      { exported: 'second', local: 'second' },
      { exported: 'helper', local: 'helper' },
      { exported: 'default', local: 'A' },
    ]);
    // Module-private classes are read too; exports name them by local.
    assert.deepEqual(
      ir.classes.map((c) => c.local),
      ['A', 'B'],
    );
  },

  'reads static displayName only as a literal': async (assert) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
const name = 'Dynamic';
export class Literal extends CardDef { static displayName = 'Literal'; }
export class Template extends CardDef { static displayName = \`Plain\`; }
export class Variable extends CardDef { static displayName = name; }
export class Getter extends CardDef { static get displayName() { return 'G'; } }
`;
    let ir = await parseModuleIR('https://realm/names.gts', source);
    let variable = unread('non-literal-display-name', {
      start: source.indexOf('= name;') + 2,
      end: source.indexOf('= name;') + 6,
    });
    let getter = unread(
      'non-literal-display-name',
      at(source, "static get displayName() { return 'G'; }"),
    );
    // The marker sits in place of the name, so a class whose name can't be
    // read doesn't look like one that inherits it.
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.displayName]),
      [
        ['Literal', 'Literal'],
        ['Template', 'Plain'],
        ['Variable', variable],
        ['Getter', getter],
      ],
    );
    assert.deepEqual(ir.unread, [variable, getter]);
  },

  'gives spans in UTF-16 offsets of the authored source': async (assert) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
const Icon = <template>😀 ünïcode 𝒳</template>;
export class Emoji extends CardDef {
  static displayName = 'Émoji 😀';
  <template>😀😀</template>
}
export class Next extends Mixin(CardDef) {}
`;
    let ir = await parseModuleIR('https://realm/emoji.gts', source);
    assert.deepEqual(ir.classes[0].span, {
      start: source.indexOf('class Emoji'),
      end: source.indexOf('}\nexport class Next') + 1,
    });
    assert.strictEqual(ir.classes[0].displayName, 'Émoji 😀');
    assert.deepEqual(
      ir.classes[1].extends,
      unread('non-literal-extends', at(source, 'Mixin(CardDef)')),
    );
  },

  'records a module that does not parse': async (assert) => {
    let badTemplate = `import { CardDef } from '@cardstack/base/card-api';
export class Broken extends CardDef {
  <template>hello</templat>
}
`;
    let ir = await parseModuleIR('https://realm/broken.gts', badTemplate);
    let { parseError, ...rest } = ir;
    assert.ok(parseError, 'a template that does not close is a parse error');
    // content-tag reads to the end looking for the closing tag, so the error
    // sits after the template opens.
    assert.ok(
      parseError!.span.start > badTemplate.indexOf('<template>hello') &&
        parseError!.span.start <= badTemplate.length,
      `the error is placed after the unclosed template (${parseError!.span.start})`,
    );
    assert.ok(
      parseError!.message.includes('(4:3)'),
      `the message names the line and column (${parseError!.message})`,
    );
    assert.deepEqual(
      rest,
      moduleIR('https://realm/broken.gts', badTemplate, {}),
      'nothing else is read from a module that does not parse',
    );

    let badScript = `import { CardDef } from '@cardstack/base/card-api';
export class Broken extends CardDef {
  static displayName = ;
}
`;
    ir = await parseModuleIR('https://realm/broken.ts', badScript);
    assert.deepEqual(ir.parseError, {
      message: 'Unexpected token (3:23)',
      span: {
        start: badScript.indexOf('= ;') + 2,
        end: badScript.indexOf('= ;') + 2,
      },
    });
    assert.deepEqual(ir.classes, []);
    assert.deepEqual(ir.imports, []);

    // The parser lets a type-only import share a class's name; the scope the
    // module is read in does not.
    let duplicate = `import { CardDef } from '@cardstack/base/card-api';
import { type Twice } from './twice';
export class Twice extends CardDef {}
`;
    ir = await parseModuleIR('https://realm/twice.gts', duplicate);
    assert.deepEqual(ir.parseError, {
      message: 'Duplicate declaration "Twice"',
      span: at(duplicate, 'Twice', 'export class'),
    });
    assert.deepEqual(ir.classes, []);
  },

  'reads a module with a decorator wherever the compiler accepts one': async (
    assert,
  ) => {
    for (let [name, card] of Object.entries({
      'before export': '@mark export class Note extends CardDef {',
      'after export': 'export @mark class Note extends CardDef {',
      'after export default':
        'export default @mark class Note extends CardDef {',
      'on a parameter':
        'class Log { write(@mark line: string) {} }\nexport class Note extends CardDef {',
      'after export, with a template':
        'export const Label = <template>hi</template>;\nexport @mark class Note extends CardDef {',
    })) {
      let source = `import { CardDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { mark } from './mark';
${card}
  @field title = contains(StringField);
}
`;
      let ir = await parseModuleIR('https://realm/note.gts', source);
      assert.strictEqual(ir.parseError, undefined, name);
      let note = ir.classes.find(({ local }) => local === 'Note');
      assert.deepEqual(
        note?.fields.map(({ name, span }) => ({
          name,
          text: source.slice(span.start, span.end),
        })),
        [
          {
            name: 'title',
            text: '@field title = contains(StringField);',
          },
        ],
        name,
      );
      assert.true(
        source.slice(note?.span.start, note?.span.end).endsWith('\n}'),
        name,
      );
    }
  },

  'a parse error is not about a decorator the compiler accepts': async (
    assert,
  ) => {
    let after = 'export @mark class Note {}';
    let parameter = 'export class Note { write(@mark line: string) {} }';
    let twice = 'export class Note {}';
    let missing = 'export { missing };';
    for (let [body, message, at] of [
      [`${after}\n${twice}`, "'Note' has already been declared", 'Note {}'],
      [`${parameter}\n${twice}`, "'Note' has already been declared", 'Note {}'],
      [`${missing}\n${after}`, "'missing' is not defined", 'missing'],
      [`${missing}\n${parameter}`, "'missing' is not defined", 'missing'],
      [
        'export class Note { line = this.#gone; write(@mark line: string) {} }',
        '#gone is not defined',
        '#gone',
      ],
    ]) {
      let source = `import { mark } from './mark';\n${body}\n`;
      let { parseError } = await parseModuleIR(
        'https://realm/note.gts',
        source,
      );
      assert.true(
        parseError?.message.includes(message),
        `${body}: ${parseError?.message}`,
      );
      assert.strictEqual(parseError?.span.start, source.lastIndexOf(at), body);
    }
  },

  'reads string-named exports and re-exports': async (assert) => {
    let source = `const value = 1;
export { value as "a-b" };
export { "c-d" } from './x';
export { "e-f" as g } from './x';
export * as "h i" from './y';
`;
    let ir = await parseModuleIR('https://realm/strings.ts', source);
    assert.deepEqual(ir.exports, [
      { exported: 'a-b', local: 'value' },
      { exported: 'c-d', from: { specifier: './x', imported: 'c-d' } },
      { exported: 'g', from: { specifier: './x', imported: 'e-f' } },
      { exported: 'h i', from: { specifier: './y', imported: '*' } },
    ]);
  },

  'reads a top-level template as a statement of its own and the default export':
    async (assert) => {
      // No semicolon before the template: it must not continue the
      // expression before it.
      let source = `import { markDefinition } from '@cardstack/base/mark-definition';
import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
export const Status = markDefinition(enumField(StringField, { displayName: 'Status' }))
<template>hi</template>
`;
      let ir = await parseModuleIR('https://realm/template-only.gts', source);
      assert.deepEqual(
        ir.classes.map((c) => [c.local, c.form, c.displayName]),
        [['Status', 'enumField', 'Status']],
      );
      assert.deepEqual(ir.exports, [
        { exported: 'Status', local: 'Status' },
        { exported: 'default', local: 'default' },
      ]);

      ir = await parseModuleIR(
        'https://realm/component.gts',
        `const Label = <template>label</template>;\nexport default Label;\n`,
      );
      assert.deepEqual(ir.exports, [{ exported: 'default', local: 'Label' }]);
    },

  'lists the template-only component module as a load only for a template in expression position':
    async (assert) => {
      let inClass = `export class Card { <template>hi</template> }\n`;
      let compiled = ['@ember/component', '@ember/template-factory'];
      let ir = await parseModuleIR('https://realm/in-class.gts', inClass);
      assert.deepEqual(ir.loads, compiled);

      ir = await parseModuleIR(
        'https://realm/both.gts',
        `const Label = <template>label</template>;\n${inClass}`,
      );
      assert.deepEqual(ir.loads, [
        ...compiled,
        '@ember/component/template-only',
      ]);
    },

  'marks a class expression binding as class-factory': async (assert) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
export const Inline = class extends CardDef {};
export default (class extends CardDef {});
const Plain = class {};
`;
    let ir = await parseModuleIR('https://realm/class-expression.gts', source);
    let first = at(source, 'class extends CardDef {}');
    let second = at(source, 'class extends CardDef {}', 'export default');
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.extends]),
      [
        ['Inline', CARD_DEF],
        ['default', CARD_DEF],
      ],
      'each keeps its parent',
    );
    assert.deepEqual(ir.unread, [
      unread('class-factory', first),
      unread('class-factory', second),
    ]);
    assert.deepEqual(ir.exports, [
      { exported: 'Inline', local: 'Inline' },
      { exported: 'default', local: 'default' },
    ]);
  },

  'reads a generic parent whatever follows it': async (assert) => {
    for (let gap of [' ', '\n']) {
      let source = `import { CardDef } from '@cardstack/base/card-api';
export class Named extends CardDef<string>${gap}implements Other {}
`;
      let ir = await parseModuleIR('https://realm/generic.gts', source);
      assert.deepEqual(
        ir.classes.map((c) => c.extends),
        [CARD_DEF],
      );
      assert.deepEqual(ir.unread, []);
    }
  },

  'reads an enumField bound to a name the module does not export': async (
    assert,
  ) => {
    // A module-private enumField used as a field type, as catalog cards do.
    let source = `import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { CardDef } from '@cardstack/base/card-api';
const Priority = enumField(StringField, { displayName: 'Priority' });
export class Task extends CardDef {}
`;
    let ir = await parseModuleIR('https://realm/task.gts', source);
    assert.deepEqual(ir.exports, [{ exported: 'Task', local: 'Task' }]);
    assert.deepEqual(ir.classes[0], {
      local: 'Priority',
      form: 'enumField',
      extends: {
        kind: 'import',
        specifier: '@cardstack/base/string',
        imported: 'default',
      },
      displayName: 'Priority',
      fields: [],
      operations: [],
      overrides: [],
      span: at(
        source,
        "Priority = enumField(StringField, { displayName: 'Priority' })",
      ),
    });
  },

  'reads an enumField displayName only from a literal config': async (
    assert,
  ) => {
    let source = `import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { config, extra, Star } from './config';
export const Named = enumField(StringField, { ...extra, displayName: 'Named', icon: Star });
export const Spread = enumField(StringField, { displayName: 'Lost', ...extra });
export const Shared = enumField(StringField, config);
export const Bare = enumField(StringField);
export const Getter = enumField(StringField, { get displayName() { return 'G'; } });
export const Method = enumField(StringField, { displayName() {} });
`;
    let ir = await parseModuleIR('https://realm/enum-config.gts', source);
    let spread = unread(
      'non-literal-display-name',
      at(source, '...extra', 'Spread'),
    );
    let shared = unread(
      'non-literal-display-name',
      at(source, 'config', 'Shared'),
    );
    let getter = unread(
      'non-literal-display-name',
      at(source, "get displayName() { return 'G'; }"),
    );
    let method = unread(
      'non-literal-display-name',
      at(source, 'displayName() {}'),
    );
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.displayName]),
      [
        ['Named', 'Named'],
        ['Spread', spread],
        ['Shared', shared],
        ['Bare', undefined],
        ['Getter', getter],
        ['Method', method],
      ],
    );
    assert.deepEqual(ir.unread, [spread, shared, getter, method]);
  },

  'reads an enumField icon as it reads a static icon': async (assert) => {
    let source = `import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import FlagIcon from '@cardstack/boxel-icons/flag';
import { extra } from './config';
const Dot = <template><svg><circle r="1"/></svg></template>;
export const Local = enumField(StringField, { options: [], icon: Dot });
export const Imported = enumField(StringField, { ...extra, displayName: 'I', icon: FlagIcon });
export const Inherited = enumField(StringField, { options: [] });
export const Text = enumField(StringField, { icon: '<svg></svg>' });
export const Spread = enumField(StringField, { displayName: 'Lost', icon: Dot, ...extra });
export const SpreadIcon = enumField(StringField, { ...extra, displayName: 'Kept' });
`;
    let ir = await parseModuleIR('https://realm/enum-icon.gts', source);
    let text = unread('non-literal-icon', at(source, "icon: '<svg></svg>'"));
    // One form, so one marker, though it may set both.
    let both = unread(
      'non-literal-display-name',
      at(source, '...extra', 'const Spread'),
    );
    let spreadIcon = unread(
      'non-literal-icon',
      at(source, '...extra', 'SpreadIcon'),
    );
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.displayName, c.icon]),
      [
        ['Local', undefined, { local: 'Dot' }],
        [
          'Imported',
          'I',
          {
            kind: 'import',
            specifier: '@cardstack/boxel-icons/flag',
            imported: 'default',
          },
        ],
        ['Inherited', undefined, undefined],
        ['Text', undefined, text],
        ['Spread', both, both],
        ['SpreadIcon', 'Kept', spreadIcon],
      ],
    );
    assert.deepEqual(ir.icons, { Dot: '<svg><circle r="1"/></svg>' });
    assert.deepEqual(ir.unread, [text, both, spreadIcon]);
  },

  'reads the names of static captures and which feeds the thumbnail': async (
    assert,
  ) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
const WIDTH = 80;
export class A extends CardDef {
  static captures: Record<string, CaptureSpec> = {
    hero: { width: WIDTH, height: 60, useAsThumbnail: true, render: Hero },
    'og-image': { width: 1200, height: 630 },
    doc: { type: 'pdf', filename() { return 'x'; } },
    off: { width: 1, height: 1, useAsThumbnail: false },
  } satisfies Captures;
}
export class B extends CardDef { static captures?: Record<string, CaptureSpec>; }
export class C extends CardDef { static captures = {}; }
export class D extends CardDef { static captures = { ...shared }; }
export class E extends CardDef { static captures = { hero: HERO }; }
export class F extends CardDef { static captures = { hero: { ...HERO } }; }
export class G extends CardDef { static captures = { hero: { useAsThumbnail: isOn } }; }
export class H extends CardDef { static captures = { [name]: {} }; }
export class I extends CardDef { static get captures() { return {}; } }
export class J extends CardDef { captures = shared; }
`;
    let ir = await parseModuleIR('https://realm/captures.gts', source);
    let markers = [
      'static captures = { ...shared };',
      'static captures = { hero: HERO };',
      'static captures = { hero: { ...HERO } };',
      'static captures = { hero: { useAsThumbnail: isOn } };',
      'static captures = { [name]: {} };',
      'static get captures() { return {}; }',
    ].map((form) => unread('non-literal-captures', at(source, form)));
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.captures]),
      [
        [
          'A',
          {
            hero: { useAsThumbnail: true },
            'og-image': { useAsThumbnail: false },
            doc: { useAsThumbnail: false },
            off: { useAsThumbnail: false },
          },
        ],
        ['B', undefined],
        ['C', {}],
        ...['D', 'E', 'F', 'G', 'H', 'I'].map((name, i) => [name, markers[i]]),
        ['J', undefined],
      ],
    );
    assert.deepEqual(ir.unread, markers);
  },

  'reads a static icon as a local name, an imported Ref or a marker': async (
    assert,
  ) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
import CalendarIcon from '@cardstack/boxel-icons/calendar';
import * as icons from '@cardstack/boxel-ui/icons';
import GlimmerComponent from '@glimmer/component';
const Literal = <template><svg><path d="M0 0"/></svg></template>;
const Drawn = <template><svg><path d={{@path}} /></svg></template>;
class Drawing extends GlimmerComponent { <template><svg></svg></template> }
export class A extends CardDef { static icon = Literal; }
export class B extends CardDef { static icon = CalendarIcon; }
export class C extends CardDef { static icon = icons.Star; }
export class D extends CardDef { static icon = Drawn; }
export class E extends CardDef { static icon = Drawing; }
export class F extends CardDef { static icon = Literal as unknown as Icon; }
export class G extends CardDef { static icon = pick(Literal); }
export class H extends CardDef { static get icon() { return Literal; } }
export class I extends CardDef { static icon = <template><svg></svg></template>; }
export class J extends CardDef {}
`;
    let ir = await parseModuleIR('https://realm/static-icon.gts', source);
    let markers = [
      'static icon = pick(Literal);',
      'static get icon() { return Literal; }',
      'static icon = <template><svg></svg></template>;',
    ].map((form) => unread('non-literal-icon', at(source, form)));
    assert.deepEqual(
      ir.classes
        .filter((c) => c.local !== 'Drawing')
        .map((c) => [c.local, c.icon]),
      [
        ['A', { local: 'Literal' }],
        [
          'B',
          {
            kind: 'import',
            specifier: '@cardstack/boxel-icons/calendar',
            imported: 'default',
          },
        ],
        [
          'C',
          {
            kind: 'namespace',
            specifier: '@cardstack/boxel-ui/icons',
            member: 'Star',
          },
        ],
        // Named, and left to the icon job: neither is in `icons`.
        ['D', { local: 'Drawn' }],
        ['E', { local: 'Drawing' }],
        ['F', { local: 'Literal' }],
        ['G', markers[0]],
        ['H', markers[1]],
        ['I', markers[2]],
        ['J', undefined],
      ],
    );
    assert.deepEqual(ir.icons, { Literal: '<svg><path d="M0 0"/></svg>' });
    assert.deepEqual(ir.unread, markers);
  },

  'lifts the icons a module exports, under their local names': async (
    assert,
  ) => {
    // The shape `@cardstack/boxel-icons` generates.
    let generated = `import type { TemplateOnlyComponent } from '@ember/component/template-only';
import type { Signature } from '../types.ts';

const IconComponent: TemplateOnlyComponent<Signature> = <template>
  <svg
    xmlns='http://www.w3.org/2000/svg'
    viewBox='0 0 24 24'
    ...attributes
  ><path stroke='none' d='M0 0h24v24H0z' /></svg>
</template>;

// @ts-expect-error this is the only way to set a name on a Template Only Component currently
IconComponent.name = 'abacus';
export default IconComponent;
`;
    let ir = await parseModuleIR('https://realm/abacus.gts', generated);
    assert.deepEqual(ir.exports, [
      { exported: 'default', local: 'IconComponent' },
    ]);
    assert.deepEqual(ir.icons, {
      IconComponent: `<svg
    xmlns='http://www.w3.org/2000/svg'
    viewBox='0 0 24 24'
  ><path stroke='none' d='M0 0h24v24H0z' /></svg>`,
    });

    let several = `const Unused = <template><svg id="unused"></svg></template>;
const B = <template><svg id="b"></svg></template>;
export const A = <template><svg id="a"></svg></template> satisfies Icon;
export let Reassigned = <template><svg id="r"></svg></template>;
export { B as Renamed };
`;
    assert.deepEqual(
      (await parseModuleIR('https://realm/several.gts', several)).icons,
      { B: '<svg id="b"></svg>', A: '<svg id="a"></svg>' },
    );
    for (let source of [
      `<template><svg id="d"></svg></template>`,
      `export default <template><svg id="d"></svg></template>;`,
    ]) {
      assert.deepEqual(
        (await parseModuleIR('https://realm/default.gts', source)).icons,
        { default: '<svg id="d"></svg>' },
        source,
      );
    }
  },

  'lifts only a template that is one svg of static markup': async (assert) => {
    let lift = async (template: string, before = '') =>
      (
        await parseModuleIR(
          'https://realm/icon.gts',
          `${before}\nexport const Icon = <template>${template}</template>;\n`,
        )
      ).icons.Icon;
    for (let [template, markup] of [
      // `...attributes` goes from wherever it is, and nothing it separates
      // runs together.
      [
        '<svg ...attributes width="1" height="1"></svg>',
        '<svg width="1" height="1"></svg>',
      ],
      [
        '<svg width="1"\n  ...attributes\n  height="1"></svg>',
        '<svg width="1"\n  height="1"></svg>',
      ],
      ['<svg ...attributes/>', '<svg/>'],
      [
        '<svg><g ...attributes><path d="M0 0" /></g></svg>',
        '<svg><g><path d="M0 0" /></g></svg>',
      ],
      // Template comments don't render, and what is around the svg isn't it.
      [
        '{{! a }}\n<!-- b --><svg {{! c }} width="1">{{!-- {{d}} --}}<g/></svg>\n',
        '<svg  width="1"><g/></svg>',
      ],
      // Entities, HTML comments and characters outside the BMP are kept.
      [
        '<svg><title>a &amp; 😀</title><!-- e --><g/></svg>',
        '<svg><title>a &amp; 😀</title><!-- e --><g/></svg>',
      ],
      ['<svg\r\n  ...attributes\r\n>\r\n<g/></svg>', '<svg\n>\n<g/></svg>'],
      [
        '<svg><linearGradient id="g"/></svg>',
        '<svg><linearGradient id="g"/></svg>',
      ],
    ]) {
      assert.strictEqual(await lift(template), markup, template);
    }
    for (let template of [
      '<svg><path d={{@path}} /></svg>',
      '<svg class="a {{@b}}"></svg>',
      '<svg {{on "click" @go}}></svg>',
      '<svg>{{yield}}</svg>',
      '<svg>{{#if @on}}<g/>{{/if}}</svg>',
      '<svg><text>\\{{raw}}</text></svg>',
      '<svg><Shape /></svg>',
      '<svg><@shape /></svg>',
      '<svg><this.shape /></svg>',
      '<svg><foreignObject><div /></foreignObject></svg>',
      '<svg><foreignobject><div />a</foreignobject></svg>',
      '<svg><title><b />a</title></svg>',
      '<svg><desc><g />a</desc></svg>',
      '<svg><style>g { fill: red; }</style><g /></svg>',
      '<svg><span /><path d="M0 0" /></svg>',
      '<svg><lineargradient id="g" /></svg>',
      '<svg></svg><svg></svg>',
      '<svg></svg><style scoped>svg { color: red; }</style>',
      'label <svg></svg>',
      '<span><svg></svg></span>',
      '<svg><g></svg>',
      '<svg><path @foo="x"/></svg>',
      '<svg @foo/>',
      '<svg><g as |x|><path/></g></svg>',
      '<svg><path ...attributes="x"/></svg>',
      '<svg><path ...attributes = "x"/></svg>',
      '<img src="icon.png" />',
    ]) {
      assert.strictEqual(await lift(template), undefined, template);
    }
    assert.strictEqual(
      await lift('<svg><path d="M0 0"/></svg>', `import path from './path';`),
      undefined,
      'an element the module binds the name of is a component',
    );
  },

  'passes over TypeScript declarations that have no value': async (assert) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
declare class Ambient extends CardDef {}
export default interface Shape { x: number }
export enum Color { Red }
export namespace Tools { export const x = 1; }
export declare const declared: number;
export abstract class Base extends CardDef {
  declare static displayName: string;
}
`;
    let ir = await parseModuleIR('https://realm/declarations.ts', source);
    assert.deepEqual(ir.exports, [
      { exported: 'Color', local: 'Color' },
      { exported: 'Tools', local: 'Tools' },
      { exported: 'Base', local: 'Base' },
    ]);
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.displayName]),
      [['Base', undefined]],
    );
    assert.deepEqual(ir.unread, []);
  },

  'reads the four field calls, directly and through a namespace import': async (
    assert,
  ) => {
    let source = `import { CardDef, field, contains as has, containsMany, linksTo, linksToMany } from '@cardstack/base/card-api';
import * as api from '@cardstack/base/card-api';
import * as shapes from './shapes';
import StringField from '@cardstack/base/string';
import { Person } from './person';

class Tag extends api.FieldDef {}

export class Post extends CardDef {
  @field title = has(StringField);
  @field tags = containsMany(Tag);
  @field author = linksTo(Person);
  @field readers = linksToMany(() => Post);
  @api.field shape = api.contains(shapes.Circle);
  static isolated = class {};
  helper() { return 1; }
  untouched = contains(StringField);
  @field title = has(StringField, { description: 'Later wins' });
}
`;
    let ir = await parseModuleIR('https://realm/post.gts', source);
    assert.deepEqual(ir.classes[1].fields, [
      // A redeclared field keeps its first position and takes its last value.
      fieldIR(
        'title',
        'contains',
        {
          kind: 'import',
          specifier: '@cardstack/base/string',
          imported: 'default',
        },
        at(
          source,
          "@field title = has(StringField, { description: 'Later wins' });",
        ),
        { options: { description: 'Later wins' } },
      ),
      fieldIR(
        'tags',
        'containsMany',
        { kind: 'local', name: 'Tag' },
        at(source, '@field tags = containsMany(Tag);'),
      ),
      fieldIR(
        'author',
        'linksTo',
        { kind: 'import', specifier: './person', imported: 'Person' },
        at(source, '@field author = linksTo(Person);'),
      ),
      fieldIR(
        'readers',
        'linksToMany',
        { kind: 'local', name: 'Post' },
        at(source, '@field readers = linksToMany(() => Post);'),
        { thunk: true },
      ),
      fieldIR(
        'shape',
        'contains',
        { kind: 'namespace', specifier: './shapes', member: 'Circle' },
        at(source, '@api.field shape = api.contains(shapes.Circle);'),
      ),
    ]);
    assert.deepEqual(ir.unread, []);
  },

  'reads field options, keeping configuration out': async (assert) => {
    let source = `import { CardDef, field, contains, linksToMany } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Person } from './person';

export class Team extends CardDef {
  @field name = contains(StringField, {
    eager: true,
    description: 'The team name',
    searchable: true,
    configuration: (self) => ({ placeholder: self.hint }),
  });
  @field members = linksToMany(Person, {
    query: {
      filter: { eq: { 'team.id': '$this.id' } },
      page: { size: 10, number: 0 },
      sort: [{ by: 'name', direction: 'asc' }],
      deleted: null,
      weight: -1,
    },
    searchable: ['name', 'email'],
    eager: false,
  });
}
`;
    let ir = await parseModuleIR('https://realm/team.gts', source);
    let [name, members] = ir.classes[0].fields;
    // A fixed key order, whatever the source's.
    assert.strictEqual(
      JSON.stringify(name.options),
      JSON.stringify({
        searchable: true,
        description: 'The team name',
        eager: true,
      }),
    );
    assert.deepEqual(members.options, {
      searchable: ['name', 'email'],
      query: {
        filter: { eq: { 'team.id': '$this.id' } },
        page: { size: 10, number: 0 },
        sort: [{ by: 'name', direction: 'asc' }],
        deleted: null,
        weight: -1,
      },
      eager: false,
    });
    assert.deepEqual(ir.unread, []);
  },

  "reads ownRealm on a linksTo, and not beside another option that decides the link's target":
    async (assert) => {
      let source = `import { CardDef, field, linksTo, linksToMany } from '@cardstack/base/card-api';
import { RealmConfig } from '@cardstack/base/realm-config';

export class Office extends CardDef {
  @field realmConfig = linksTo(() => RealmConfig, { ownRealm: true });
  @field queried = linksTo(() => RealmConfig, { ownRealm: true, query: { page: { size: 1 } } });
  @field many = linksToMany(() => RealmConfig, { ownRealm: true });
  @field off = linksTo(() => RealmConfig, { ownRealm: false });
}
`;
      let ir = await parseModuleIR('https://realm/office.gts', source);
      let [realmConfig, queried, many, off] = ir.classes[0].fields;
      assert.deepEqual(realmConfig.options, { ownRealm: true });
      assert.deepEqual(realmConfig.unknownOptions, []);
      assert.deepEqual(queried.options, { query: { page: { size: 1 } } });
      assert.strictEqual(queried.unknownOptions.length, 1);
      assert.deepEqual(many.options, {});
      assert.strictEqual(many.unknownOptions.length, 1);
      assert.deepEqual(off.options, {});
      assert.deepEqual(
        ir.unread.map(({ reason }) => reason),
        ['unknown-option', 'unknown-option', 'non-literal-option'],
      );
    },

  'reads the formula forms by their import bindings': async (assert) => {
    let source = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import { bxl as b, fx as formula, jq } from '@cardstack/bxl';
import * as bxlNs from '@cardstack/bxl';
import NumberField from '@cardstack/base/number';
import { StatusTag } from './status';
import * as tags from './tags';
import { netOf, clampMin } from './money';
import total from './totals';
import * as tax from './tax';

function fx(strings) { return strings; }

export class Order extends CardDef {
  @field a = contains(NumberField, { computeVia: b\`"Label: \\(Name)"\` });
  @field b = contains(NumberField, { computeVia: b(formula\`Subtotal * 2\`) });
  @field c = contains(StatusTag, { computeVia: b(jq\`{ label: .name }\`, { as: StatusTag }) });
  @field d = contains(NumberField, {
    computeVia: b.with({ clampMin, netOf, addTax: tax.addTax })\`clampMin(netOf(Total); 0)\`,
  });
  @field e = contains(StatusTag, {
    computeVia: b.with({ netOf })(jq\`.total\`, { as: tags.Status }),
  });
  @field f = contains(NumberField, { computeVia: bxlNs.bxl(bxlNs.fx\`1\`) });
  @field g = contains(NumberField, { computeVia: b(fx\`1\`) });
  @field h = contains(NumberField, { computeVia: b.with({ total })\`total(1)\` });
}
`;
    let ir = await parseModuleIR('https://realm/order.gts', source);
    let computeVia = ir.classes[0].fields.map((f) => f.options.computeVia);
    let netOf: Ref = {
      kind: 'import',
      specifier: './money',
      imported: 'netOf',
    };
    assert.deepEqual(computeVia, [
      {
        mode: 'tag',
        // BXL's own interpolation and the literal's escapes are kept as written.
        source: '"Label: \\(Name)"',
        with: {},
        span: at(source, 'b`"Label: \\(Name)"`'),
      },
      {
        mode: 'fx',
        source: 'Subtotal * 2',
        with: {},
        span: at(source, 'b(formula`Subtotal * 2`)'),
      },
      {
        mode: 'jq',
        source: '{ label: .name }',
        with: {},
        as: { kind: 'import', specifier: './status', imported: 'StatusTag' },
        span: at(source, 'b(jq`{ label: .name }`, { as: StatusTag })'),
      },
      {
        mode: 'tag',
        source: 'clampMin(netOf(Total); 0)',
        with: {
          clampMin: {
            kind: 'import',
            specifier: './money',
            imported: 'clampMin',
          },
          netOf,
          addTax: { kind: 'namespace', specifier: './tax', member: 'addTax' },
        },
        span: at(
          source,
          'b.with({ clampMin, netOf, addTax: tax.addTax })`clampMin(netOf(Total); 0)`',
        ),
      },
      {
        mode: 'jq',
        source: '.total',
        with: { netOf },
        as: { kind: 'namespace', specifier: './tags', member: 'Status' },
        span: at(source, 'b.with({ netOf })(jq`.total`, { as: tags.Status })'),
      },
      {
        mode: 'fx',
        source: '1',
        with: {},
        span: at(source, 'bxlNs.bxl(bxlNs.fx`1`)'),
      },
      // A local \`fx\` isn't BXL's, so the call has no formula literal.
      unread('bxl-string-form', at(source, 'fx`1`', '@field g')),
      // A helper is exported under its def name, so a default import can't
      // name one.
      unread('with-not-literal', at(source, '{ total }', '@field h')),
    ]);
  },

  'marks an alias of bxl as bxl-string-form, called or used as a tag': async (
    assert,
  ) => {
    let source = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import { expr, expression as e } from '@cardstack/bxl';
import NumberField from '@cardstack/base/number';

export class Line extends CardDef {
  @field a = contains(NumberField, { computeVia: e('Price * 2') });
  @field b = contains(NumberField, { computeVia: e\`Price * 3\` });
  @field c = contains(NumberField, { computeVia: expr\`Price * 4\` });
}
`;
    let ir = await parseModuleIR('https://realm/line.gts', source);
    assert.deepEqual(
      ir.classes[0].fields.map((f) => f.options.computeVia),
      ["e('Price * 2')", 'e`Price * 3`', 'expr`Price * 4`'].map((formula) =>
        unread('bxl-string-form', at(source, formula)),
      ),
    );
  },

  "reads the module's own exported helpers declared above a formula": async (
    assert,
  ) => {
    let source = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import { bxl, fx, jq } from '@cardstack/bxl';
import NumberField from '@cardstack/base/number';

export const twice = fx\`def twice(x): x * 2;\`;
const half = jq\`def half($x): $x / 2;\`;
const hidden = fx\`def hidden(x): x;\`;
export const notHelper = fx\`1 + 1\`;
export const plain = (x) => x;
export class Shape extends CardDef {}

export class Order extends CardDef {
  @field a = contains(NumberField, { computeVia: bxl.with({ twice, half })\`twice(half(Total))\` });
  @field b = contains(NumberField, { computeVia: bxl.with({ hidden })\`hidden(1)\` });
  @field c = contains(NumberField, { computeVia: bxl.with({ below })\`below(1)\` });
  @field d = contains(NumberField, { computeVia: bxl.with({ notHelper })\`notHelper\` });
  @field e = contains(NumberField, { computeVia: bxl.with({ plain })\`plain(1)\` });
  @field f = contains(NumberField, { computeVia: bxl.with({ Shape })\`Shape(1)\` });
}
export const below = fx\`def below(x): x;\`;
export { half };
`;
    let ir = await parseModuleIR('https://realm/order.gts', source);
    let order = ir.classes.find(({ local }) => local === 'Order')!;
    assert.deepEqual(
      order.fields.map((f) => f.options.computeVia),
      [
        {
          mode: 'tag',
          source: 'twice(half(Total))',
          with: {
            twice: { kind: 'local', name: 'twice' },
            half: { kind: 'local', name: 'half' },
          },
          span: at(source, 'bxl.with({ twice, half })`twice(half(Total))`'),
        },
        // Not exported, so the IR doesn't record it.
        unread('with-not-literal', at(source, '{ hidden }')),
        // Not initialized yet when the browser runs the class.
        unread('with-not-literal', at(source, '{ below }')),
        unread('with-not-literal', at(source, '{ notHelper }')),
        unread('with-not-literal', at(source, '{ plain }')),
        unread('with-not-literal', at(source, '{ Shape }')),
      ],
    );
    assert.deepEqual(
      ir.helpers.map(({ exported }) => exported),
      ['twice', 'half', 'below'],
    );
  },

  'reads exported fx and jq literals holding a def as helpers': async (
    assert,
  ) => {
    let source = `import { fx, jq as query } from '@cardstack/bxl';
export const netOf = fx\`def netOf(amount; pct): amount - amount * pct / 100;\`;
const clampMin = fx\`
  def clampMin(x; lo): MAX(x; lo);\`;
const pick = query\`def pick: .name;\`;
const unexported = fx\`def unexported(x): x;\`;
export const notHelper = fx\`1 + 1\`;
export const commented = query\`# the name
def commented: .name;\`;
export { clampMin, pick as picker };
export default fx\`def total(x): x;\`;
`;
    let ir = await parseModuleIR('https://realm/money.gts', source);
    assert.deepEqual(ir.helpers, [
      {
        exported: 'netOf',
        defName: 'netOf',
        mode: 'fx',
        source: 'def netOf(amount; pct): amount - amount * pct / 100;',
        span: at(
          source,
          'fx`def netOf(amount; pct): amount - amount * pct / 100;`',
        ),
      },
      {
        exported: 'clampMin',
        defName: 'clampMin',
        mode: 'fx',
        source: '\n  def clampMin(x; lo): MAX(x; lo);',
        span: {
          start: source.indexOf('fx`', source.indexOf('const clampMin')),
          end: source.indexOf('`;', source.indexOf('const clampMin')) + 1,
        },
      },
      // Exported under another name than its def: lint and the resolver
      // reject it, the parser records it as written.
      {
        exported: 'picker',
        defName: 'pick',
        mode: 'jq',
        source: 'def pick: .name;',
        span: at(source, 'query`def pick: .name;`'),
      },
      {
        exported: 'commented',
        defName: 'commented',
        mode: 'jq',
        source: '# the name\ndef commented: .name;',
        span: at(source, 'query`# the name\ndef commented: .name;`'),
      },
      {
        exported: 'default',
        defName: 'total',
        mode: 'fx',
        source: 'def total(x): x;',
        span: at(source, 'fx`def total(x): x;`'),
      },
    ]);
    assert.deepEqual(ir.unread, []);
  },

  'hands an operation declaration on as data': async (assert) => {
    let source = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import { operation, params, actor, instance, realmConfig, card, linkTo, bxl, type OperationDeclaration } from '@cardstack/base/operations';
import * as ops from '@cardstack/base/operations';
import StringField from '@cardstack/base/string';
import * as shared from './shared';
import { AUTH } from './auth';

const URL = 'https://api.example.com/v1';
const LIMIT = 10;

export class Clinician extends CardDef {
  @field name = contains(StringField);

  @operation static acceptCase = {
    base: 'transform',
    params: { mrn: StringField, peer: linkTo(() => Clinician), group: linkTo(shared.Group) },
    assert: { unique: 'caseload', by: params('mrn'), snapshot: true, message: \`Already there\` },
    append: { to: 'caseload', value: card(params('peer')) },
    set: { owner: actor(), source: instance(), approver: realmConfig('approver'), note: instance('note') },
    transformations: bxl\`.count |= . + \\(1)\`,
  } satisfies OperationDeclaration;

  @ops.operation static fetch = {
    base: 'callApi',
    url: URL,
    headers: AUTH,
    query: { limit: LIMIT, offset: -1, tag: \`v\${LIMIT}\`, id: ops.params('id'), none: null },
  } as const;
}
`;
    let ir = await parseModuleIR('https://realm/clinician.gts', source);
    assert.deepEqual(ir.classes[0].operations, [
      {
        name: 'acceptCase',
        declaration: {
          base: 'transform',
          params: {
            mrn: {
              $def: {
                kind: 'import',
                specifier: '@cardstack/base/string',
                imported: 'default',
              },
            },
            peer: { $linkTo: { $def: { kind: 'local', name: 'Clinician' } } },
            group: {
              $linkTo: {
                $def: {
                  kind: 'namespace',
                  specifier: './shared',
                  member: 'Group',
                },
              },
            },
          },
          assert: {
            unique: 'caseload',
            by: { $ref: 'params', key: 'mrn' },
            snapshot: true,
            message: 'Already there',
          },
          append: {
            to: 'caseload',
            value: { $ref: 'card', value: { $ref: 'params', key: 'peer' } },
          },
          set: {
            owner: { $ref: 'actor' },
            source: { $ref: 'instance' },
            approver: { $ref: 'realmConfig', key: 'approver' },
            note: { $ref: 'instance', key: 'note' },
          },
          // The operations tag joins its raw text, as it does at run time.
          transformations: { $bxl: '.count |= . + \\(1)' },
        },
        span: {
          start: source.indexOf('@operation static acceptCase'),
          end:
            source.indexOf('satisfies OperationDeclaration;') +
            'satisfies OperationDeclaration;'.length,
        },
      },
      {
        name: 'fetch',
        declaration: {
          base: 'callApi',
          url: 'https://api.example.com/v1',
          // An imported constant can't be read here; it stays a reference.
          headers: {
            $def: { kind: 'import', specifier: './auth', imported: 'AUTH' },
          },
          query: {
            limit: 10,
            offset: -1,
            tag: 'v10',
            id: { $ref: 'params', key: 'id' },
            none: null,
          },
        },
        span: {
          start: source.indexOf('@ops.operation static fetch'),
          end: source.indexOf('} as const;') + '} as const;'.length,
        },
      },
    ]);
    assert.deepEqual(ir.unread, []);
  },

  'marks an operation declaration it cannot read as operation-form': async (
    assert,
  ) => {
    let source = `import { CardDef } from '@cardstack/base/card-api';
import { operation, params } from '@cardstack/base/operations';
import { buildDeclaration, extra } from './build';

const schema = buildDeclaration();
let changing = { a: 1 };
const first = second;
const second = first;
const e0 = 'x';
${Array.from({ length: 30 }, (_, i) => `const e${i + 1} = [e${i}, e${i}];`).join('\n')}

export class Ops extends CardDef {
  @operation static built = buildDeclaration();
  @operation static spread = { base: 'transform', ...extra };
  @operation static call = { base: 'transform', set: { when: Date.now() } };
  @operation static badParams = { base: 'transform', set: { a: params('') } };
  @operation instanceLevel = { base: 'read' };
  @operation static notAClass = { base: 'transform', params: { a: schema } };
  @operation static mutable = { base: 'transform', params: { a: changing } };
  @operation static cycle = { base: 'transform', params: { a: first } };
  @operation static early = { base: 'transform', set: { a: LATER } };
  @operation static huge = { base: 'transform', set: { a: e30 } };
}
const LATER = 'later';
`;
    let ir = await parseModuleIR('https://realm/ops.gts', source);
    let marks = [
      at(source, 'buildDeclaration()', '@operation static built'),
      at(source, '...extra'),
      at(source, 'Date.now()'),
      at(source, "params('')"),
      at(source, "@operation instanceLevel = { base: 'read' };"),
      // A module binding that holds no class the IR records is not read as
      // one.
      at(source, 'schema', 'notAClass'),
      at(source, 'changing', 'static mutable'),
      at(source, 'first', 'static cycle'),
      // Declared after the class: not yet initialized when the static runs.
      at(source, 'LATER', 'static early'),
      // A value bigger than the evaluation budget isn't read.
      at(source, 'e30', 'static huge'),
    ].map((span) => unread('operation-form', span));
    assert.deepEqual(
      ir.classes[0].operations.map((o) => [o.name, o.declaration]),
      [
        ['built', marks[0]],
        ['spread', marks[1]],
        ['call', marks[2]],
        ['badParams', marks[3]],
        ['instanceLevel', marks[4]],
        ['notAClass', marks[5]],
        ['mutable', marks[6]],
        ['cycle', marks[7]],
        ['early', marks[8]],
        ['huge', marks[9]],
      ],
    );
    assert.deepEqual(ir.unread, marks);
  },

  'marks an operation that other code in the module changes': async (
    assert,
  ) => {
    let read = async (inClass: string, after: string, before = '') => {
      let source = `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';
${before}
export class Base extends CardDef {
  @operation static archive = { base: 'transform', set: { a: 1 } };
}
export class Pet extends Base {
  @operation static rename = { base: 'transform', label: 'Rename', set: { a: 'x' } };
  @operation static close = { base: 'transform', set: { list: ['x'] } };
  ${inClass}
}
${after}
`;
      let ir = await parseModuleIR('https://realm/pet.gts', source);
      let marked = ir.classes
        .flatMap((c) => c.operations)
        .filter((o) => 'kind' in (o.declaration as object))
        .map((o) => {
          let { reason, span } = o.declaration as Unread;
          assert.strictEqual(reason, 'operation-form');
          return [o.name, source.slice(span.start, span.end)];
        });
      let expected = new Set(marked.map(([, text]) => text));
      assert.deepEqual(
        new Set(ir.unread.map((u) => source.slice(u.span.start, u.span.end))),
        expected,
        'every marker is held by an operation',
      );
      return marked;
    };

    // In the class.
    for (let [code, name, change] of [
      [
        'static { (this as any).rename.nonGrantable = true; }',
        'rename',
        '(this as any).rename.nonGrantable = true',
      ],
      [
        'static { [1].forEach(() => { this.close.set.list.push("y"); }); }',
        'close',
        'this.close.set.list.push("y")',
      ],
      [
        'static seal() { delete this.rename.label; }',
        'rename',
        'delete this.rename.label',
      ],
      [
        'static { this.archive.nonGrantable = true; }',
        'archive',
        'this.archive.nonGrantable = true',
      ],
      [
        'static { super.archive.nonGrantable = true; }',
        'archive',
        'super.archive.nonGrantable = true',
      ],
      [
        'static { const self = this; self.rename.nonGrantable = true; }',
        'rename',
        'self.rename.nonGrantable = true',
      ],
    ]) {
      assert.deepEqual(await read(code, ''), [[name, change]], code);
    }

    // After it.
    for (let [code, name, change] of [
      [
        'Object.assign(Pet.rename, { nonGrantable: true });',
        'rename',
        'Object.assign(Pet.rename, { nonGrantable: true })',
      ],
      [
        "Reflect.set(Pet['rename'], 'nonGrantable', true);",
        'rename',
        "Reflect.set(Pet['rename'], 'nonGrantable', true)",
      ],
      [
        '(Pet.rename as any).nonGrantable = true;',
        'rename',
        '(Pet.rename as any).nonGrantable = true',
      ],
      [
        'function seal() { Pet.rename.nonGrantable = true; } seal();',
        'rename',
        'Pet.rename.nonGrantable = true',
      ],
      ['[Pet.rename.label] = ["Other"];', 'rename', '[Pet.rename.label]'],
      [
        'const op = Pet.rename; op.nonGrantable = true;',
        'rename',
        'op.nonGrantable = true',
      ],
      [
        'const { close: { set } } = Pet; const { rename } = Pet; const { set: s } = rename; s.a = "y";',
        'rename',
        's.a = "y"',
      ],
      [
        'const Alias = Pet; Alias.rename.nonGrantable = true;',
        'rename',
        'Alias.rename.nonGrantable = true',
      ],
      [
        'let op, C; C = Pet; op = C.rename; op.nonGrantable = true;',
        'rename',
        'op.nonGrantable = true',
      ],
      [
        "const { rename: { set: s = {} } } = Pet; s.a = 'y';",
        'rename',
        "s.a = 'y'",
      ],
      [
        '(other ?? Pet.rename).nonGrantable = true;',
        'rename',
        '(other ?? Pet.rename).nonGrantable = true',
      ],
      [
        '(Object as any).assign?.(Pet.rename, {});',
        'rename',
        '(Object as any).assign?.(Pet.rename, {})',
      ],
    ]) {
      assert.deepEqual(await read('', code), [[name, change]], code);
    }
    let each = 'Pet[name].nonGrantable = true';
    assert.deepEqual(
      await read('', `for (let name of ['rename']) { ${each}; }`),
      [
        ['archive', each],
        ['rename', each],
        ['close', each],
      ],
      'a name the parser cannot read may be any operation',
    );

    // Code that leaves the declaration as it is written.
    for (let [inClass, after] of [
      ['static label = this.rename.label;', ''],
      ['static { if (this.rename.nonGrantable) { warn(); } }', ''],
      ['static { this.cache.size = 1; }', ''],
      ['static #cache = {}; static { this.#cache.size = 1; }', ''],
      ['run() { return invoke(Pet.rename); }', ''],
      ['run() { this.rename.nonGrantable = true; }', ''],
      ['', 'console.log(Pet.rename.label, Pet.close.set.list.length);'],
      ['', 'const copy = { ...Pet.rename };'],
      ['', 'register(Pet);'],
      // Cards derive one operation from another this way.
      ['static also = derive(this.rename);', 'derive(Pet.close.set);'],
      ['', 'let op = Pet.rename; op = other; const { label } = Pet.rename;'],
      // The browser keeps the object the declaration made.
      ['', "Pet.rename = { base: 'transform' };"],
      ['', 'function f(Pet) { Pet.rename.nonGrantable = true; }'],
      ['', 'type Rename = typeof Pet.rename;'],
    ]) {
      assert.deepEqual(await read(inClass, after), [], inClass || after);
    }

    // A constant the declaration uses.
    let uses = '@operation static use = { base: "transform", set: SET };';
    let before = "const LIST = ['x']; const SET = { list: LIST };";
    for (let code of ['LIST.push("y")', 'SET.list = []']) {
      assert.deepEqual(await read(uses, `${code};`, before), [['use', code]]);
    }
    assert.deepEqual(
      await read(uses, 'register(SET); LIST.map(String);', before),
      [],
    );
    assert.deepEqual(
      await read(
        '@operation static use = { base: "create", of: TYPE };',
        'TYPE.label = "x";',
        'class Other extends CardDef {} const TYPE = Other;',
      ),
      [],
      'a class the declaration names is not part of it',
    );
  },

  'follows an operation through more variables than the stack has room for':
    async (assert) => {
      let count = 12_000;
      let names = Array.from({ length: count }, (_, i) => `a${i}`);
      let source = `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';
export class Pet extends CardDef {
  @operation static rename = { base: 'transform' };
}
const a0 = Pet.rename;
${names
  .slice(1)
  .map((name, i) => `const ${name} = a${i};`)
  .join('\n')}
a${count - 1}.nonGrantable = true;
`;
      let ir = await parseModuleIR('https://realm/pet.gts', source);
      let [{ span }] = ir.unread;
      assert.strictEqual(
        source.slice(span.start, span.end),
        `a${count - 1}.nonGrantable = true`,
      );
    },

  'records a change to a static of a class in another module': async (
    assert,
  ) => {
    let source = `import { Pet } from './pet';
import * as ns from './other';
import { track } from 'tracker';
export class Dog extends Pet {
  static { this.rename.nonGrantable = true; }
  static { super.close.label = 'x'; }
  static label = this.rename.label;
}
Dog[name].label = 'y';
Object.assign(Pet.archive, {});
ns.Toy.sell.label = 'z';
track.state.on = true;
`;
    let ir = await parseModuleIR('https://realm/dog.gts', source);
    assert.deepEqual(ir.unread, []);
    let pet = { kind: 'import', specifier: './pet', imported: 'Pet' };
    let toy = { kind: 'namespace', specifier: './other', member: 'Toy' };
    assert.deepEqual(
      ir.inheritedChanges!.map(({ through, name, span }) => [
        through,
        name,
        source.slice(span.start, span.end),
      ]),
      [
        [pet, 'rename', 'this.rename.nonGrantable = true'],
        [pet, 'close', "super.close.label = 'x'"],
        [pet, undefined, "Dog[name].label = 'y'"],
        [pet, 'archive', 'Object.assign(Pet.archive, {})'],
        [toy, 'sell', "ns.Toy.sell.label = 'z'"],
      ] as any,
    );
  },

  'marks code that changes a constant two classes use once': async (assert) => {
    let change = "SET.a = 'y'";
    let source = `import { CardDef } from '@cardstack/base/card-api';
import { operation } from '@cardstack/base/operations';
const SET = { a: 'x' };
export class A extends CardDef { @operation static go = { base: 'transform', set: SET }; }
export class B extends CardDef { @operation static go = { base: 'transform', set: SET }; }
${change};
`;
    let ir = await parseModuleIR('https://realm/a.gts', source);
    let marker = unread('operation-form', at(source, change));
    assert.deepEqual(ir.unread, [marker]);
    assert.deepEqual(
      ir.classes.map(({ operations }) => operations[0].declaration),
      [marker, marker],
    );
  },

  'reads primitives, serializer names and serialization overrides': async (
    assert,
  ) => {
    let source = `import { FieldDef, formatQuery, serialize } from '@cardstack/base/card-api';
import { fieldSerializer, primitive } from '@cardstack/runtime-common';
import { pickName } from './names';

// A realm primitive naming a registered serializer.
export class PolicyPredicateField extends FieldDef {
  static [primitive]: Record<string, unknown>;
  static [fieldSerializer] = 'policy-predicate' as const;
}
// A realm primitive naming none: its value passes through.
export class Passthrough extends FieldDef {
  static [primitive]: string;
}
// A serializer name that isn't a string literal.
export class Computed extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = pickName();
}
// A hook override, outside the base realm.
export class Custom extends FieldDef {
  static [primitive]: string;
  static [formatQuery](value: string) { return value.toLowerCase(); }
  static [serialize] = (value: string) => value;
  static [formatQuery](value: string) { return value; }
}
`;
    let ir = await parseModuleIR('https://realm/primitives.gts', source);
    let nonLiteral = unread(
      'non-literal-serializer',
      at(source, 'static [fieldSerializer] = pickName();'),
    );
    let overrideSpans = [
      at(
        source,
        'static [formatQuery](value: string) { return value.toLowerCase(); }',
      ),
      at(source, 'static [serialize] = (value: string) => value;'),
      at(source, 'static [formatQuery](value: string) { return value; }'),
    ];
    assert.deepEqual(
      ir.classes.map((c) => [
        c.local,
        c.primitive,
        c.serializerName,
        c.overrides,
      ]),
      [
        ['PolicyPredicateField', true, 'policy-predicate', []],
        ['Passthrough', true, undefined, []],
        ['Computed', true, nonLiteral, []],
        // \`[primitive]\` is not an override.
        ['Custom', true, undefined, ['formatQuery', 'serialize']],
      ],
    );
    assert.deepEqual(ir.unread, [
      nonLiteral,
      ...overrideSpans.map((span) => unread('serializer-override', span)),
    ]);

    // The base realm may override the hooks, under either of its spellings,
    // and its modules import the card API relatively.
    let baseSource = source.replace(
      "from '@cardstack/base/card-api'",
      "from './card-api'",
    );
    for (let url of [`${BASE_URL}custom.gts`, '@cardstack/base/custom.gts']) {
      let base = await parseModuleIR(url, baseSource);
      assert.deepEqual(
        base.classes.map((c) => [c.local, c.primitive, c.overrides]),
        [
          ['PolicyPredicateField', true, []],
          ['Passthrough', true, []],
          ['Computed', true, []],
          ['Custom', true, ['formatQuery', 'serialize']],
        ],
        url,
      );
      assert.deepEqual(
        base.unread,
        [
          unread(
            'non-literal-serializer',
            at(baseSource, 'static [fieldSerializer] = pickName();'),
          ),
        ],
        url,
      );
    }
    // Outside the base realm a relative './card-api' is a realm module.
    let realm = await parseModuleIR('https://realm/primitives.gts', baseSource);
    assert.deepEqual(realm.classes[3].overrides, []);

    // Each symbol counts only from a module that exports it: the card API
    // doesn't export `fieldSerializer`.
    let wrongModule = await parseModuleIR(
      'https://realm/wrong.gts',
      `import { FieldDef, fieldSerializer } from '@cardstack/base/card-api';
import { primitive } from '@cardstack/runtime-common';
export class F extends FieldDef {
  static [primitive]: string;
  static [fieldSerializer] = 'number';
}
`,
    );
    assert.deepEqual(
      [wrongModule.classes[0].primitive, wrongModule.classes[0].serializerName],
      [true, undefined],
    );
  },

  'reads a platform module by the platform names it declares': async (
    assert,
  ) => {
    // The card API defines `field` and `contains` rather than importing
    // them, and its own definitions use them.
    let source = `import { primitive } from '@cardstack/runtime-common';
export function field() {}
export function contains() {}
export class FieldDef {
  static [primitive]: unknown;
}
export class StringField extends FieldDef {}
export class CardDef extends FieldDef {
  @field title = contains(StringField);
}
`;
    let url = `${BASE_URL}card-api.gts`;
    let ir = await parseModuleIR(url, source);
    assert.deepEqual(ir.classes.find((c) => c.local === 'CardDef')?.fields, [
      fieldIR(
        'title',
        'contains',
        { kind: 'local', name: 'StringField' },
        at(source, '@field title = contains(StringField);'),
      ),
    ]);
    assert.deepEqual(ir.unread, []);

    // Anywhere else, the same declarations are ordinary functions.
    ir = await parseModuleIR('https://realm/card-api.gts', source);
    assert.deepEqual(ir.classes.find((c) => c.local === 'CardDef')?.fields, []);
  },

  'marks platform functions used outside static forms': async (assert) => {
    let source = `import { CardDef, field, contains, linksTo } from '@cardstack/base/card-api';
import * as api from '@cardstack/base/card-api';
import { bxl } from '@cardstack/bxl';
import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { wrap } from './wrap';
import { audited } from './audit';

const has = contains;
function make() { return enumField(StringField); }
const text = () => contains(StringField);
const wrapped = wrap(linksTo);
const withBound = bxl.with;
const { containsMany: many } = api;
export { contains as reexported };
export default contains;
namespace Inner { export const c = contains; }

export class Doc extends CardDef {
  @field title = has(StringField);
  @field body = api['contains'](StringField);
  @field total = contains(StringField, { computeVia: bxl });
  static types: typeof contains;
  names(fields: string[]) {
    // A parameter that shadows an import is a different binding.
    return fields.map((field) => field.length);
  }
  label() { return api['CardDef'].name; }
  // An ignored member: no index row depends on it.
  get kinds() { return [contains, api].length; }
  // A wrapped decorator isn't \`@field\`, so the member is ignored, but the
  // field is lost: passing \`field\` along is not a static form.
  @audited(field) audit = contains(StringField);
}
`;
    let ir = await parseModuleIR('https://realm/doc.gts', source);
    assert.deepEqual(ir.unread, [
      unread('platform-name-not-static', at(source, 'contains', 'const has')),
      // A field function or enumField call in a function runs when the
      // function does, not when the module is evaluated.
      unread('platform-name-not-static', at(source, 'enumField', 'return ')),
      unread('platform-name-not-static', at(source, 'contains', '() => ')),
      unread('platform-name-not-static', at(source, 'linksTo', 'wrap(')),
      unread('platform-name-not-static', at(source, 'bxl', 'withBound')),
      unread(
        'platform-name-not-static',
        at(source, 'api', '{ containsMany: many }'),
      ),
      unread(
        'platform-name-not-static',
        at(source, 'contains', 'namespace Inner'),
      ),
      unread(
        'field-initializer',
        at(source, 'has(StringField)', '@field title'),
      ),
      // One code per form: the computed member inside the initializer isn't
      // reported again.
      unread('field-initializer', at(source, "api['contains'](StringField)")),
      unread('platform-name-not-static', at(source, 'bxl', 'computeVia: ')),
      unread('platform-name-not-static', at(source, 'field', '@audited(')),
    ]);
    assert.deepEqual(
      ir.classes[0].fields.map((f) => [f.name, f.options.computeVia]),
      [
        [
          'total',
          unread('platform-name-not-static', at(source, 'bxl', 'computeVia: ')),
        ],
      ],
    );
  },

  'gives every unread reason a fixture': async (assert) => {
    for (let reason of unreadReasons) {
      let fixture = UNREAD_FIXTURES[reason];
      assert.ok(fixture, `${reason} has a fixture`);
      if (!fixture) {
        continue;
      }
      let source = `${FIXTURE_IMPORTS}\n${fixture.source}\n`;
      let ir = await parseModuleIR('https://realm/fixture.gts', source);
      assert.deepEqual(
        ir.unread,
        [unread(reason, at(source, fixture.at, fixture.after))],
        reason,
      );
    }
  },

  'marks a member only by its decorator, not by a call spelled like a field call':
    async (assert) => {
      let source = `import Component from '@glimmer/component';
import { tracked } from '@glimmer/tracking';
import { contains } from './array-utils';
export class Picker extends Component { @tracked has = contains([1], 1); }
`;
      let ir = await parseModuleIR('https://realm/picker.gts', source);
      assert.deepEqual(ir.unread, []);
      assert.strictEqual(ir.classes[0].unreadMembers, undefined);
    },

  'names the getters, methods and plain properties of a class': async (
    assert,
  ) => {
    let source = `import { CardDef, StringField, field, contains } from '@cardstack/base/card-api';
export class Result extends CardDef {
  static kinds = ['a'];
  static of() {}
  @field name = contains(StringField);
  color = 'red';
  'quoted' = 1;
  declare declared: string;
  constructor() { super(); }
  get label() { return 'Result'; }
  set label(value) {}
  set tint(value) {}
  shout() {}
  [computed]() {}
}
export class Plain extends CardDef { @field name = contains(StringField); }
`;
    let ir = await parseModuleIR('https://realm/result.gts', source);
    assert.deepEqual(
      ir.classes.map(({ otherMembers }) => otherMembers),
      [['color', 'quoted', 'label', 'shout'], undefined],
    );
  },

  'reads a local extends only when it names a class in the module': async (
    assert,
  ) => {
    let source = `import * as api from '@cardstack/base/card-api';
import { CardDef } from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import StringField from '@cardstack/base/string';
import { Mixin } from './mixin';

export class Early extends Later {}
const Base = Mixin(CardDef);
export class FromFactory extends Base {}
const Alias = CardDef;
export class FromAlias extends Alias {}
const { CardDef: Destructured } = api;
export class FromDestructured extends Destructured {}
export class FromGlobal extends Error {}
class Later extends CardDef {}
class Plain {}
export class FromPlain extends Plain {}
const Tone = enumField(StringField, {});
export class FromEnum extends Tone {}
const Inline = class extends CardDef {};
export class FromInline extends Inline {}
`;
    let ir = await parseModuleIR('https://realm/local-extends.gts', source);
    let local = (name: string): Ref => ({ kind: 'local', name });
    let marked = (name: string, from: string) =>
      unread('non-literal-extends', at(source, name, from));
    assert.deepEqual(
      ir.classes.map((c) => [c.local, c.extends]),
      [
        // A class declared below still counts: class names are collected first.
        ['Early', local('Later')],
        ['FromFactory', marked('Base', 'extends Base')],
        ['FromAlias', marked('Alias', 'extends Alias')],
        ['FromDestructured', marked('Destructured', 'extends Destructured')],
        ['FromGlobal', marked('Error', 'extends Error')],
        ['Later', { kind: 'import', specifier: CARD_API, imported: 'CardDef' }],
        // A class with no extends has no ClassIR, but it is still a class.
        ['FromPlain', local('Plain')],
        [
          'Tone',
          {
            kind: 'import',
            specifier: '@cardstack/base/string',
            imported: 'default',
          },
        ],
        ['FromEnum', local('Tone')],
        ['Inline', CARD_DEF],
        ['FromInline', local('Inline')],
      ],
    );
  },

  'keeps spans in the authored source when it starts with a byte order mark':
    async (assert) => {
      let source = `\uFEFFimport { CardDef } from '@cardstack/base/card-api';
const Label = <template>label</template>;
export class Marked extends Mixin(CardDef) {
  <template>hi</template>
}
`;
      let ir = await parseModuleIR('https://realm/bom.gts', source);
      assert.strictEqual(ir.parseError, undefined);
      assert.deepEqual(
        ir.classes.map((c) => [c.local, c.extends]),
        [
          [
            'Marked',
            unread('non-literal-extends', at(source, 'Mixin(CardDef)')),
          ],
        ],
      );
    },

  'reads only the imports of a module past the size limit': async (assert) => {
    let imports = `import { a } from './a';
import './side-effect';
export * from "../b";
const load = () => import('./lazy');
const named = () => import(/* webpackChunkName: "chunk" */ './chunk');
const all = { ...import('./spread') };
import /* a */ { b } from // b
  './comments';
import qr from 'https://cdn.jsdelivr.net/npm/qrcode@1.5.4/+esm';
import dom from 'https://esm.sh/react-dom@18.2.0?deps=react@18.2.0,scheduler@0.23.0';
import spaced from './my%20module';
import internal from '#internal';
const text = "nothing can be imported from '//'";
export class Invoice extends CardDef {}
`;
    let small = await parseModuleIR('https://realm/bundle.ts', imports);
    assert.strictEqual(small.parseError, undefined);

    // One is past the limit by its text. In the other each `!` is a node of
    // its own that the text doesn't show, so only parsing it tells.
    for (let [what, filler] of [
      ['many words', 'f(1);'.repeat(150_000)],
      ['many operators', '!!!!!!!!a;'.repeat(30_000)],
    ]) {
      let ir = await parseModuleIR('https://realm/bundle.ts', imports + filler);
      assert.true(isPastLimit(ir), what);
      assert.deepEqual(ir.classes, [], what);
      assert.deepEqual(ir.loads, small.loads, what);
    }
  },

  'reads a module that is large only for the text in it': async (assert) => {
    let data = 'q83vEjRWeJCrze8SNFZ4kKvN+/'.repeat(100_000);
    let ir = await parseModuleIR(
      'https://realm/texture.gts',
      `import { CardDef } from '@cardstack/base/card-api';
const texture = '${data}';
export class Texture extends CardDef {}
`,
    );
    assert.strictEqual(ir.parseError, undefined);
    assert.deepEqual(
      ir.classes.map(({ local }) => local),
      ['Texture'],
    );
  },

  'gives the same bytes the same IR': async (assert) => {
    for (let [url, source] of [
      ['https://realm/invoice.gts', INVOICE],
      ['https://realm/ticket.gts', TICKET],
    ]) {
      let first = JSON.stringify(await parseModuleIR(url, source));
      let second = JSON.stringify(await parseModuleIR(url, source));
      assert.strictEqual(first, second, url);
    }
  },
} as SharedTests<{}>);

export default tests;
