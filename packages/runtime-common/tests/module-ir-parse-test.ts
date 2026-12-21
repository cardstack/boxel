import { computeContentHash } from '../content-hash.ts';
import type { SharedTests } from '../helpers/index.ts';
import { parseModuleIR } from '../module-ir/parse.ts';
import type {
  ClassIR,
  ModuleIR,
  Ref,
  Span,
  Unread,
  UnreadReason,
} from '../module-ir/types.ts';
import { baseRealmAliasURL as BASE_URL } from '../realm-prefixes.ts';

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

// A ClassIR with the member-level lists, which this parser leaves empty,
// filled in, keeping the key order of the format.
function cls(
  head: Pick<ClassIR, 'local' | 'form' | 'extends'> &
    Partial<Pick<ClassIR, 'marked' | 'displayName'>>,
  span: Span,
) {
  return { ...head, fields: [], operations: [], overrides: [], span };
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
    classes: rest.classes ?? [],
    helpers: [],
    icons: {},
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

// The three examples of the Module IR format document, verbatim.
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
  @field status = base.contains(Status);
  @field age = base.contains(StringField, { computeVia: function () { return ago(this.created); } });
}
`;

const CARD_API = '@cardstack/base/card-api';
const CARD_DEF: Ref = {
  kind: 'import',
  specifier: CARD_API,
  imported: 'CardDef',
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
        classes: [
          cls(
            {
              local: 'Invoice',
              form: 'class',
              extends: CARD_DEF,
              displayName: 'Invoice',
            },
            {
              start: INVOICE.indexOf('class Invoice'),
              end: INVOICE.lastIndexOf('}') + 1,
            },
          ),
        ],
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
      }),
    );
  },

  'reads the format document’s factory and namespace example': async (
    assert,
  ) => {
    let url = 'https://realm/ticket.gts';
    let extendsSpan = at(TICKET, 'Timestamped(base.CardDef)', 'class Ticket');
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
              extends: {
                kind: 'import',
                specifier: '@cardstack/base/string',
                imported: 'default',
              },
              marked: true,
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
              extends: unread('non-literal-extends', extendsSpan),
            },
            {
              start: TICKET.indexOf('class Ticket'),
              end: TICKET.lastIndexOf('}') + 1,
            },
          ),
        ],
        unread: [unread('non-literal-extends', extendsSpan)],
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
      ir.classes.map((c) => [
        c.local,
        c.form,
        c.extends,
        c.marked,
        c.displayName,
      ]),
      [
        ['Note', 'class', CARD_DEF, undefined, undefined],
        [
          'Tone',
          'enumField',
          {
            kind: 'import',
            specifier: `${BASE_URL}string`,
            imported: 'default',
          },
          true,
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
        ir.classes.map((c) => [c.local, c.form, c.marked]),
        [['Bare', 'enumField', undefined]],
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
        ir.classes.map((c) => [c.local, c.form, c.marked, c.displayName]),
        [['Status', 'enumField', true, 'Status']],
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
        ['Inline', unread('class-factory', first)],
        ['default', unread('class-factory', second)],
      ],
    );
    assert.deepEqual(ir.exports, [
      { exported: 'Inline', local: 'Inline' },
      { exported: 'default', local: 'default' },
    ]);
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
import { config, extra } from './config';
export const Named = enumField(StringField, { ...extra, displayName: 'Named' });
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
        [
          'Inline',
          unread(
            'class-factory',
            at(source, 'class extends CardDef {}', 'const Inline'),
          ),
        ],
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
