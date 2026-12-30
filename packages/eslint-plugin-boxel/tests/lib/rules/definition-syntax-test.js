'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const rule = require('../../../lib/rules/definition-syntax');
const plugin = require('../../../lib');
const { Linter, RuleTester } = require('eslint');
const parser = require('ember-eslint-parser');
const {
  unreadReasons,
} = require('../../../../runtime-common/module-ir/types.ts');
const bxlExports = require('../../../../bxl/src/index.ts');

const languageOptions = { parser, ecmaVersion: 2022, sourceType: 'module' };

const IMPORTS = `
import { CardDef, FieldDef, contains, field, linksTo, queryableValue } from '@cardstack/base/card-api';
import enumField from '@cardstack/base/enum';
import { markDefinition } from '@cardstack/base/mark-definition';
import NumberField from '@cardstack/base/number';
import { operation } from '@cardstack/base/operations';
import StringField from '@cardstack/base/string';
import { fieldSerializer } from '@cardstack/runtime-common';
import { bxl, fx, jq } from '@cardstack/bxl';
`;

// The codes the rule reports that are the resolver's, not the parser's.
const NAME_CODES = [
  'helper-name-mismatch',
  'unknown-serializer',
  'with-key-mismatch',
  'non-realm-definition',
];

// One module for each reason code, with « » around what the rule reports.
const REJECTED = {
  'non-realm-definition': `
    import { MoneyField } from '@acme/fields';
    export class Order extends CardDef {
      @field price = contains(«MoneyField»);
    }`,
  'non-literal-extends': `
    export class Ticket extends «withTimestamps(CardDef)» {
      @field title = contains(StringField);
    }`,
  'class-factory': `
    export const Status = markDefinition(«statusField(['open'])»);`,
  'field-initializer': `
    export class Person extends CardDef {
      @field nickname = «optionalText()»;
    }`,
  'non-reference-type': `
    export class Person extends CardDef {
      @field name = contains(«types['name']»);
    }`,
  'js-compute': `
    const Icon = <template><svg><title>é🎟</title></svg></template>; export class Person extends CardDef {
      static icon = Icon;
      @field name = contains(StringField, {
        computeVia: «function () {
          return this.id;
        }»,
      });
    }`,
  'bxl-interpolation': `
    export class Line extends CardDef {
      @field total = contains(NumberField, { computeVia: bxl(«fx\`Price * \${TAX}\`») });
    }`,
  'bxl-string-form': `
    export class Line extends CardDef {
      @field total = contains(NumberField, { computeVia: bxl(«'Price * 2'») });
    }`,
  'with-not-literal': `
    export class Line extends CardDef {
      @field net = contains(NumberField, { computeVia: bxl.with(«helpers»)\`netOf(Price)\` });
    }`,
  'options-not-literal': `
    export class Product extends CardDef {
      @field sku = contains(StringField, «shared»);
    }`,
  'unknown-option': `
    export class Product extends CardDef {
      @field sku = contains(StringField, { «required: true» });
    }`,
  'non-literal-option': `
    export class Product extends CardDef {
      @field sku = contains(StringField, { «description: HELP» });
    }`,
  'non-literal-display-name': `
    export class Invoice extends CardDef {
      static displayName = «NAME»;
    }`,
  'non-literal-icon': `
    export class Invoice extends CardDef {
      «static icon = makeIcon();»
    }`,
  'non-literal-captures': `
    export class Invoice extends CardDef {
      «static captures = CAPTURES;»
    }`,
  'serializer-override': `
    export class EmailField extends FieldDef {
      «static [queryableValue](value) {
        return value;
      }»
    }`,
  'non-literal-serializer': `
    export class DateField extends FieldDef {
      «static [fieldSerializer] = NAME;»
    }`,
  'operation-form': `
    export class Ticket extends CardDef {
      @operation static reset = { base: 'transform', set: { status: «defaultStatus()» } };
    }`,
  'platform-name-not-static': `
    const stored = «field»;`,
  'platform-name-not-imported': `
    import { field as stored } from './shared';
    export class Contact extends CardDef {
      «@stored» email = contains(StringField);
    }`,
  'compiled-decorator': `
    export class Contact extends CardDef {
      static {
        «dt7948.g(this.prototype, 'email', [field], function () {
          return contains(StringField);
        })»;
      }
    }`,
  'bxl-options': `
    export class Survey extends CardDef {
      @field best = contains(NumberField, {
        computeVia: bxl(jq\`.scores | max\`, «{ memoize: false }»),
      });
    }`,
  'helper-name-mismatch': `
    export const discount = «fx\`def netOf(amount): amount * 0.9;\`»;`,
  'unknown-serializer': `
    export class WeightField extends FieldDef {
      «static [fieldSerializer] = 'kilograms';»
    }`,
  'with-key-mismatch': `
    export const netOf = fx\`def netOf(amount): amount * 0.9;\`;
    export class Order extends CardDef {
      @field net = contains(NumberField, {
        computeVia: bxl.with({ «net: netOf» })\`net(Price)\`,
      });
    }`,
};

// For each code about what a formula says, a rejected formula with « » around
// what the rule reports and an allowed one, in each form. `helpers` are the
// literals the formula passes to `bxl.with`, each exported by its key.
const FORMULAS = {
  'bxl-syntax': {
    fx: [{ formula: 'Price * «(»Quantity' }, { formula: 'Price * (Quantity)' }],
    jq: [{ formula: '.price «)» * 2' }, { formula: '(.price) * 2' }],
  },
  'helper-not-one-def': {
    fx: [
      {
        formula: 'net(Price)',
        helpers: { net: '«fx`def net(n): n; def tax(n): n;`»' },
      },
      { formula: 'net(Price)', helpers: { net: 'fx`def net(n): n;`' } },
    ],
    jq: [
      {
        formula: 'net(.price)',
        helpers: { net: '«jq`def net(n): n; net(1)`»' },
      },
      {
        formula: 'net(.price)',
        helpers: { net: 'jq`def net(n): def tax: 2; n * tax;`' },
      },
    ],
  },
  'helper-shadows-builtin': {
    fx: [
      {
        formula: 'sum(Out; Back)',
        helpers: { sum: '«fx`def sum(a; b): a + b;`»' },
      },
      {
        formula: 'addUp(Out; Back)',
        helpers: { addUp: 'fx`def addUp(a; b): a + b;`' },
      },
    ],
    jq: [
      {
        formula: 'round(.price; 2)',
        helpers: { round: '«jq`def round(n; d): n;`»' },
      },
      {
        formula: 'rounded(.price)',
        helpers: { rounded: 'jq`def rounded(n): n | round;`' },
      },
    ],
  },
  'recursive-helper': {
    fx: [
      {
        formula: 'half(Price)',
        helpers: {
          half: 'fx`def half(n): twice(n) / 4;`',
          twice: '«fx`def twice(n): half(n) * 4;`»',
        },
      },
      {
        formula: 'half(Price)',
        helpers: {
          half: 'fx`def half(n): twice(n) / 4;`',
          twice: 'fx`def twice(n): n * 2;`',
        },
      },
    ],
    jq: [
      {
        formula: 'down(.price)',
        helpers: { down: '«jq`def down(n): down(n - 1);`»' },
      },
      {
        formula: 'down(.price)',
        helpers: { down: 'jq`def down(n): [range(n)] | reverse;`' },
      },
    ],
  },
  'unknown-helper': {
    fx: [
      { formula: 'Price + «netOf»(Price; 10)' },
      {
        formula: 'Price + netOf(Price; 10)',
        helpers: { netOf: 'fx`def netOf(n; pct): n * pct;`' },
      },
    ],
    jq: [{ formula: '«price» * 2' }, { formula: '.price * 2' }],
  },
  'derive-call-banned': {
    fx: [
      { formula: 'YEAR(«TODAY»()) - BirthYear' },
      { formula: 'BirthYear + 18' },
    ],
    jq: [
      {
        formula: 'age(.born)',
        helpers: { age: 'jq`def age(d): «now» - d;`' },
      },
      { formula: '.now - .born' },
    ],
  },
  'derive-context-banned': {
    fx: [
      { formula: '"For " & «@User».name' },
      { formula: '"For @User " & Owner' },
    ],
    jq: [{ formula: '«$new».price' }, { formula: '.price as $n | $n' }],
  },
  'derive-try-banned': {
    fx: [
      { formula: '«try» (.raw | tonumber) catch 0' },
      { formula: '(.raw | tonumber?) // 0' },
    ],
    jq: [{ formula: '«try» .raw' }, { formula: '.try?' }],
  },
  'derive-assignment-banned': {
    fx: [{ formula: 'Price «+=» 2' }, { formula: 'Price = 2' }],
    jq: [{ formula: '(.tags «|=» sort) | .tags' }, { formula: '.price == 2' }],
  },
  'derive-recursive-descent-banned': {
    fx: [{ formula: '[«..» | numbers] | add' }, { formula: 'SUM(Amounts)' }],
    jq: [{ formula: '[«..» | numbers] | add' }, { formula: '.amounts | add' }],
  },
  'derive-control-flow-banned': {
    fx: [
      { formula: '«label» $found | .scores[]' },
      { formula: '[.scores[] | select(. >= 60)][0]' },
    ],
    jq: [
      { formula: '«label» $found | .scores[]' },
      { formula: 'first(.scores[])' },
    ],
  },
  'derive-format-banned': {
    fx: [{ formula: '.rows | «@csv»' }, { formula: '.rows | join(",")' }],
    jq: [{ formula: '.rows | «@json»' }, { formula: '.rows | tojson' }],
  },
  // The message is about the `def`, which the formula's text doesn't place.
  'derive-def-recursive': {
    fx: [
      { formula: 'def down(n): down(n + 1); down(Start)', whole: true },
      { formula: 'def down(n): n + 1; down(Start)' },
    ],
    jq: [
      { formula: 'def down: down; down', whole: true },
      { formula: 'def down: .start; down' },
    ],
  },
};

function formulaModule(form, { formula, helpers = {}, whole }) {
  let literal = `${form}\`${formula}\``;
  let keys = Object.keys(helpers).join(', ');
  let call = `${keys ? `bxl.with({ ${keys} })` : 'bxl'}(${literal})`;
  return computed(whole ? `«${call}»` : call, {
    before: Object.entries(helpers)
      .map(([key, helper]) => `export const ${key} = ${helper};`)
      .join('\n'),
  });
}

// A card whose one computed field is `formula`.
function computed(
  formula,
  { bxlImport = '{ bxl, fx, jq }', before = '' } = {},
) {
  return `
import { CardDef, contains, field } from '@cardstack/base/card-api';
import NumberField from '@cardstack/base/number';
import ${bxlImport} from '@cardstack/bxl';
${before}
export class Line extends CardDef {
  @field total = contains(NumberField, { computeVia: ${formula} });
}`;
}

const HELPER = 'export const netOf = fx`def netOf(amount): amount * 0.9;`;';

// Each string form with what the autofix makes of it, and the import of
// `@cardstack/bxl` before and after.
const FIXED = [
  { from: `bxl('Price * 2')`, to: 'bxl`Price * 2`' },
  { from: 'bxl(`Price * 2`)', to: 'bxl`Price * 2`' },
  // The text is what the string's escapes stand for.
  {
    from: String.raw`bxl('"Costs \\(.price)"')`,
    to: 'bxl`"Costs \\(.price)"`',
  },
  { from: String.raw`bxl('Price *\n  2')`, to: 'bxl`Price *\n  2`' },
  { from: String.raw`bxl('"\uD83D\uDE00\t"')`, to: 'bxl`"\u{1F600}\t"`' },
  { from: String.raw`bxl('"it\'s"')`, to: 'bxl`"it\'s"`' },
  {
    from: `bxl('Price * 2', { as: undefined })`,
    to: 'bxl(fx`Price * 2`, { as: undefined })',
  },
  {
    from: `bxl.with({ netOf })('netOf(Price)')`,
    to: 'bxl.with({ netOf })`netOf(Price)`',
    // The browser refuses a string here, so the module didn't load.
    throws: 'not a plain string',
  },
  {
    from: 'expression(jq`.price * 3`)',
    to: 'bxl(jq`.price * 3`)',
    imports: ['{ expression, jq }', '{ expression, jq, bxl }'],
  },
  {
    from: 'expression`Price * 3`',
    to: 'bxl`Price * 3`',
    imports: ['{ expression }', '{ expression, bxl }'],
  },
  {
    from: `e('Price * 3')`,
    to: 'b`Price * 3`',
    imports: ['{ expr as e, bxl as b }', '{ expr as e, bxl as b }'],
  },
  {
    from: `expr('Price * 3', { memoize: false })`,
    to: 'bxl(fx`Price * 3`, { memoize: false })',
    imports: ['{ expr }', '{ expr, bxl, fx }'],
  },
  // An import with no names is replaced to add some.
  {
    from: `expr('Price * 3', { memoize: false })`,
    to: 'bxl(fx`Price * 3`, { memoize: false })',
    imports: [
      `{} from '@cardstack/bxl';\nimport { expr }`,
      `{ bxl, fx } from '@cardstack/bxl';\nimport { expr }`,
    ],
  },
  {
    from: `ns.expr('Price * 3', { as: undefined })`,
    to: 'ns.bxl(ns.fx`Price * 3`, { as: undefined })',
    imports: ['* as ns', '* as ns'],
  },
];

// String forms the autofix leaves for the author.
const NOT_FIXED = [
  // A template literal can't hold these as written.
  { from: `bxl('"\`"')` },
  { from: `bxl('"\${Price}"')` },
  { from: String.raw`bxl('Price \\')` },
  { from: String.raw`bxl('Price\r\n* 2')` },
  { from: String.raw`bxl('"\0"')` },
  { from: String.raw`bxl('"\uD83D"')` },
  // The fix would drop the comment.
  { from: `bxl(/* doubled */ 'Price * 2')` },
  {
    from: `ns /* doubled */ .expr('Price * 2', { memoize: false })`,
    bxlImport: '* as ns',
  },
  { from: `bxl(formula)`, before: `const formula = 'Price * 2';` },
  { from: `bxl()` },
  // The name `bxl` is taken.
  {
    from: `expression('Price * 2')`,
    bxlImport: '{ expression }',
    before: 'const bxl = 1;',
  },
];

function positionAt(text, index) {
  let lines = text.slice(0, index).split('\n');
  return { line: lines.length, column: lines.at(-1).length + 1 };
}

function rejected(code) {
  return unmark(IMPORTS + REJECTED[code]);
}

function unmark(marked) {
  let start = marked.indexOf('«');
  let end = marked.indexOf('»') - 1;
  let source = marked.replace(/[«»]/g, '');
  let from = positionAt(source, start);
  let to = positionAt(source, end);
  return {
    source,
    span: {
      line: from.line,
      column: from.column,
      endLine: to.line,
      endColumn: to.column,
    },
  };
}

function lintAt(stage, source) {
  vi.stubEnv('INDEXING_STAGE', stage);
  try {
    return new Linter().verify(
      source,
      [{ files: ['**/*.gts'], languageOptions, ...plugin.configs.definitions }],
      'card.gts',
    );
  } finally {
    vi.unstubAllEnvs();
  }
}

new RuleTester({ languageOptions }).run('definition-syntax', rule, {
  valid: [
    {
      filename: 'invoice.gts',
      code: `${IMPORTS}
        const InvoiceIcon = <template><svg><path d="M4 4h16" /></svg></template>;

        export const Status = markDefinition(
          enumField(StringField, { options: loadOptions() }),
        );

        export class Invoice extends CardDef {
          static displayName = 'Invoice';
          static icon = InvoiceIcon;
          @field parent = linksTo(() => Invoice, { searchable: true });
          @field status = contains(Status);
          @field price = contains(NumberField, { configuration: configure() });
          @field total = contains(NumberField, { computeVia: bxl\`Price * 2\` });

          get isLarge() {
            return compute(this.total);
          }
          static embedded = <template>{{@model.total}}</template>;
        }
      `,
    },
    // A name is the platform's only when it is imported from the platform.
    {
      filename: 'local.gts',
      code: `
        import { field } from './my-decorators';
        const stored = field;
      `,
    },
    // Classes that aren't definitions, whatever they look like.
    {
      filename: 'ordinary.gts',
      code: `
        import GlimmerComponent from '@glimmer/component';
        import { Component } from '@cardstack/base/card-api';

        export class NotFound extends Error {}
        class Widget extends HTMLElement {}
        export class Panel extends resizable(GlimmerComponent) {}
        export class Named extends GlimmerComponent {
          static displayName = NAME;
        }
        export const Badge = class extends Component {
          <template>{{@model.title}}</template>
        };
      `,
    },
    // Names that match, whichever way the helper is exported or imported.
    {
      filename: 'helpers.gts',
      code: `${IMPORTS}
        import { netOf as imported } from './money';
        export const netOf = fx\`def netOf(amount): amount * 0.9;\`;
        const local = jq\`def atLeast(n): [., n] | max;\`;
        export { local as atLeast };
        const unused = fx\`def other(amount): amount;\`;
        // A formula with a def of its own isn't a helper.
        export const doubled = fx\`def twice(n): n * 2; twice(Price)\`;
        export class Order extends CardDef {
          @field net = contains(NumberField, {
            computeVia: bxl.with({ netOf, atLeast: local })\`netOf(Price)\`,
          });
          // Nothing looked up what the module it comes from declares.
          @field other = contains(NumberField, {
            computeVia: bxl.with({ discounted: imported })\`discounted(Price)\`,
          });
        }
        export class WeightField extends FieldDef {
          static [fieldSerializer] = 'number';
        }
      `,
    },
    ...Object.entries(FORMULAS).flatMap(([code, forms]) =>
      Object.entries(forms).map(([form, [, allowed]]) => ({
        name: `${code} in ${form}, allowed`,
        filename: 'card.gts',
        code: formulaModule(form, allowed),
      })),
    ),
    // Nothing here says what an imported helper is, so nothing it could explain
    // is reported.
    {
      name: 'formulas that depend on an imported helper',
      filename: 'card.gts',
      code: `${IMPORTS}
        import { netOf, rate } from './money';
        import * as money from './money';
        export const total = fx\`def total(n): netOf(n) + rate;\`;
        export class Order extends CardDef {
          @field a = contains(NumberField, {
            computeVia: bxl.with({ netOf, rate })\`netOf(Price; 10) * rate\`,
          });
          @field b = contains(NumberField, {
            computeVia: bxl.with({ total, netOf, rate })\`total(Price)\`,
          });
          @field c = contains(NumberField, {
            computeVia: bxl.with({ now: money.now })(jq\`now\`),
          });
        }
      `,
    },
    // Nothing here says what another realm module declares.
    {
      name: 'classes from modules nothing looked up',
      filename: 'card.gts',
      code: `${IMPORTS}
        import { Base, Range } from './base';
        import { MoneyField } from 'https://cdn.example.com/money.js';
        export class Order extends Base {
          @field price = contains(MoneyField);
          @field range = contains(Range, { computeVia: bxl(jq\`{}\`, { as: Range }) });
        }
      `,
    },
    // The parent a class shares with a definition holds the field.
    {
      name: 'an as that a card further down holds in a field',
      filename: 'card.gts',
      code: `${IMPORTS}
        class Range extends FieldDef {}
        class Ranged extends CardDef {
          @field best = contains(FieldDef, { computeVia: bxl(jq\`{}\`, { as: Range }) });
        }
        export class Survey extends Ranged {
          @field range = contains(Range);
        }
      `,
    },
    // No formula passes the helper, and the other formulas aren't a field's.
    {
      name: 'a helper and a formula no field uses',
      filename: 'card.gts',
      code: `${IMPORTS}
        export const since = jq\`def since(d): now - d;\`;
        export const text = bxl\`NOW()\`;
      `,
    },
    // ESLint's parser accepts this module and this rule's doesn't.
    { filename: 'twice.ts', code: `const a = 1; const a = field;` },
  ],
  invalid: [
    {
      name: 'a class only a definition in the module leads to',
      filename: 'card.gts',
      code: `${IMPORTS}
        class Stamped extends stamp(FieldDef) {}
        export class Ticket extends CardDef {
          @field stamped = contains(Stamped);
        }
      `,
      errors: [{ messageId: 'non-literal-extends' }],
    },
    {
      name: 'a class whose parent another realm module may define',
      filename: 'card.gts',
      code: `
        import { Base } from './base';
        export class Ticket extends Base {
          static displayName = NAME;
        }
      `,
      errors: [{ messageId: 'non-literal-display-name' }],
    },
    ...Object.keys(REJECTED).map((code) => {
      let { source, span } = rejected(code);
      return {
        name: code,
        filename: 'card.gts',
        code: source,
        output:
          code === 'bxl-string-form'
            ? source.replace("bxl('Price * 2')", 'bxl`Price * 2`')
            : null,
        errors: [{ messageId: code, ...span }],
      };
    }),
    ...Object.entries(FORMULAS).flatMap(([code, forms]) =>
      Object.entries(forms).map(([form, [bad]]) => {
        let { source, span } = unmark(formulaModule(form, bad));
        return {
          name: `${code} in ${form}`,
          filename: 'card.gts',
          code: source,
          output: null,
          errors: [{ messageId: code, ...span }],
        };
      }),
    ),
    ...[
      [
        'a parent from a package',
        `import { Base } from '@acme/cards';
        export class Order extends «Base» { @field price = contains(NumberField); }`,
        'non-realm-definition',
      ],
      [
        'the parent of an enumField',
        `import { Text } from '@acme/fields';
        export const Status = markDefinition(enumField(«Text», { options: [] }));`,
        'non-realm-definition',
      ],
      [
        'the parent of an enumField in a field',
        `import { Text } from '@acme/fields';
        export class Order extends CardDef { @field status = contains(enumField(«Text», { options: [] })); }`,
        'non-realm-definition',
      ],
      [
        'a type that extends nothing',
        `class Plain {}
        export class Order extends CardDef { @field price = contains(«Plain»); }`,
        'class-factory',
      ],
      [
        'an as that nothing can name',
        `class Range extends FieldDef {}
        export class Survey extends CardDef {
          @field best = contains(FieldDef, { computeVia: bxl(jq\`{}\`, «{ as: Range }») });
        }`,
        'bxl-options',
      ],
      [
        'an as that names a component',
        `import Component from '@glimmer/component';
        export class Panel extends Component {}
        export class Survey extends CardDef {
          @field best = contains(FieldDef, { computeVia: bxl(jq\`{}\`, «{ as: Panel }») });
        }`,
        'bxl-options',
      ],
    ].map(([name, marked, messageId]) => {
      let { source, span } = unmark(IMPORTS + marked);
      return {
        name,
        filename: 'card.gts',
        code: source,
        errors: [{ messageId, ...span }],
      };
    }),
    {
      name: 'what is wrong beside an imported helper',
      filename: 'card.gts',
      code: `${IMPORTS}
        import { netOf } from './money';
        export class Order extends CardDef {
          @field net = contains(NumberField, {
            computeVia: bxl.with({ netOf })\`netOf(NOW()) + fee(Price)\`,
          });
        }
      `,
      errors: [
        { messageId: 'derive-call-banned' },
        { messageId: 'unknown-helper' },
      ],
    },
    {
      name: 'a fault in a helper once, however many formulas pass it',
      filename: 'card.gts',
      code: `${IMPORTS}
        export const age = jq\`def age(d): now - d;\`;
        export class Person extends CardDef {
          @field a = contains(NumberField, { computeVia: bxl.with({ age })\`age(Born)\` });
          @field b = contains(NumberField, { computeVia: bxl.with({ age })\`age(Died)\` });
        }
      `,
      errors: [{ messageId: 'derive-call-banned' }],
    },
    {
      name: 'every unknown name a helper calls',
      filename: 'card.gts',
      code: computed('bxl.with({ total })`total(Price)`', {
        before: 'export const total = fx`def total(n): fee(n) + tax(n);`;',
      }),
      errors: [
        { messageId: 'unknown-helper' },
        { messageId: 'unknown-helper' },
      ],
    },
    // A helper's own text doesn't say what the formula passed with it.
    {
      name: 'a helper another helper needs, at the formula',
      filename: 'card.gts',
      ...(({ source, span }) => ({
        code: source,
        errors: [{ messageId: 'unknown-helper', ...span }],
      }))(
        unmark(
          computed('«bxl.with({ total })`total(Price)`»', {
            before: 'export const total = fx`def total(n): n + fee(n);`;',
          }),
        ),
      ),
    },
    // The text of a template literal has one character for each line break here,
    // so an offset into it isn't one into the module.
    {
      name: 'the whole form when its lines end in CRLF',
      filename: 'card.gts',
      ...(({ source, span }) => ({
        code: source,
        errors: [{ messageId: 'derive-call-banned', ...span }],
      }))(unmark(computed('«bxl`Price\r\n + NOW()`»'))),
    },
    {
      name: 'a mismatched key when the helper has the wrong name too is one form',
      filename: 'card.gts',
      code: `${IMPORTS}
        export const discount = fx\`def netOf(amount): amount * 0.9;\`;
        export class Order extends CardDef {
          @field net = contains(NumberField, {
            computeVia: bxl.with({ discount })\`discount(Price)\`,
          });
        }
      `,
      errors: [{ messageId: 'helper-name-mismatch' }],
    },
    {
      name: 'the key of a call after bxl.with',
      filename: 'card.gts',
      code: `${IMPORTS}
        export const netOf = jq\`def netOf(f): f * 0.9;\`;
        export class Order extends CardDef {
          @field net = contains(NumberField, {
            computeVia: bxl.with({ 'net': netOf })(jq\`net(.price)\`),
          });
        }
      `,
      errors: [{ messageId: 'with-key-mismatch' }],
    },
    ...FIXED.map(({ from, to, imports = [] }) => ({
      name: `fixes ${from}${imports[0] ? ` with import ${imports[0]}` : ''}`,
      filename: 'card.gts',
      code: computed(from, { bxlImport: imports[0], before: HELPER }),
      output: computed(to, { bxlImport: imports[1], before: HELPER }),
      errors: [{ messageId: 'bxl-string-form' }],
    })),
    ...NOT_FIXED.map(({ from, ...module }) => ({
      name: `leaves ${from}`,
      filename: 'card.gts',
      code: computed(from, module),
      output: null,
      errors: [{ messageId: 'bxl-string-form' }],
    })),
  ],
});

test('every reason code has a message and a case here', () => {
  let codes = [
    ...new Set([
      ...unreadReasons,
      ...NAME_CODES,
      ...bxlExports.BXL_FORMULA_VIOLATION_CODES,
    ]),
  ].sort();
  expect(Object.keys(rule.meta.messages).sort()).toEqual(codes);
  expect([...Object.keys(REJECTED), ...Object.keys(FORMULAS)].sort()).toEqual(
    codes,
  );
});

test('a message about a formula says what is wrong in it', () => {
  let message = (code, form) =>
    lintAt(
      'browser-fallback',
      unmark(formulaModule(form, FORMULAS[code][form][0])).source,
    )[0].message;
  expect(message('bxl-syntax', 'fx')).toMatch(
    /^This isn't valid BXL: Unclosed '\('\. \(bxl-syntax: /,
  );
  expect(message('recursive-helper', 'fx')).toContain('twice → half → twice');
  expect(message('unknown-helper', 'fx')).toContain('`netOf` isn');
  expect(message('derive-call-banned', 'fx')).toContain("can't call `TODAY`");
  for (let [code, forms] of Object.entries(FORMULAS)) {
    for (let form of Object.keys(forms)) {
      // ESLint leaves a placeholder it has no value for as it is.
      expect(message(code, form)).not.toMatch(/\{\{|undefined/);
    }
  }
});

test('a message about a name says which names differ', () => {
  let messages = NAME_CODES.map(
    (code) => lintAt('browser-fallback', rejected(code).source)[0].message,
  );
  expect(messages[0]).toContain('exported as `discount`');
  expect(messages[0]).toContain('its `def` is named `netOf`');
  expect(messages[1]).toContain("no serializer named 'kilograms'");
  expect(messages[2]).toContain('The key `net` differs');
  expect(messages[2]).toContain('Pass the helper as `netOf`');
});

test('what was looked up about an import is reported where this module uses it', () => {
  let helper = (source, exported = 'netOf', defName = exported) => ({
    kind: 'helper',
    moduleURL: 'https://realm.example/other',
    helper: {
      exported,
      defName,
      mode: 'jq',
      source,
      span: { start: 0, end: 9999 },
    },
  });
  let fn = { kind: 'other' };
  let card = { kind: 'class', isDefinition: true, end: 'base-def' };
  // Each use of the imports `x` and `y` from './other', with « » around what is
  // reported.
  let cases = [
    [
      'bxl.with({ «net: x» })`net(Price)`',
      'with-key-mismatch',
      { x: helper('def netOf(n): n;') },
    ],
    [
      'bxl.with({ «net: ns.x» })`net(Price)`',
      'with-key-mismatch',
      { x: helper('def netOf(n): n;') },
    ],
    [
      'bxl.with({ netOf: x })`netOf(Price)`',
      undefined,
      { x: helper('def netOf(n): n;') },
    ],
    ['bxl.with({ netOf: x })`netOf(Price)`', undefined, {}],
    [
      'bxl.with({ netOf: x })`«netOf»(Price; 2)`',
      'unknown-helper',
      { x: helper('def netOf(n): n;') },
    ],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'derive-call-banned',
      { x: helper('def netOf(n): now;') },
    ],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'bxl-syntax',
      { x: helper('def netOf(n): (n;') },
    ],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'recursive-helper',
      { x: helper('def netOf(n): netOf(n);') },
    ],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'unknown-helper',
      { x: helper('def netOf(n): fee(n);') },
    ],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'helper-not-one-def',
      { x: helper('def netOf(n): n; def b: 1;') },
    ],
    [
      'bxl.with({ «twice: x» })`twice(Price)`',
      'helper-not-one-def',
      { x: helper('def net(n): n; net(.price)', 'twice', 'net') },
    ],
    [
      'bxl.with({ «sum: x» })`sum(Price; 1)`',
      'helper-shadows-builtin',
      { x: helper('def sum(a; b): a;', 'sum') },
    ],
    ['bxl.with({ «netOf: x» })`netOf(Price)`', 'helper-not-one-def', { x: fn }],
    [
      'bxl.with({ «netOf: x» })`netOf(Price)`',
      'helper-not-one-def',
      { x: card },
    ],
    // Its own module reports the helper's name.
    [
      'bxl.with({ net: x })`net(Price)`',
      undefined,
      { x: helper('def netOf(n): n;', 'net', 'netOf') },
    ],
    ['bxl(jq`{}`, «{ as: x }»)', 'bxl-options', { x: fn }],
    [
      'bxl(jq`{}`, «{ as: ns.x }»)',
      'bxl-options',
      { x: { ...card, isDefinition: false, end: 'non-realm' } },
    ],
    ['bxl(jq`{}`, { as: x })', undefined, { x: card }],
    ['bxl(jq`{}`, { as: x })', undefined, {}],
  ].map(([formula, ...rest]) => [
    `export class Order extends CardDef {
      @field net = contains(NumberField, { computeVia: ${formula} });
    }`,
    ...rest,
  ]);
  for (let [target, code] of [
    [{ kind: 'non-realm' }, 'non-realm-definition'],
    [{ ...card, end: 'non-realm' }, 'non-realm-definition'],
    [fn, 'class-factory'],
    [{ ...card, end: 'other' }, 'class-factory'],
    [card, undefined],
    // The marker in the other module says why.
    [{ ...card, end: 'unread' }, undefined],
    [{ kind: 'base-def' }, undefined],
  ]) {
    cases.push(
      [
        `export class Order extends CardDef { @field a = contains(«x»); }`,
        code,
        { x: target },
      ],
      [
        `export class Order extends «x» { @field a = contains(NumberField); }`,
        code,
        { x: target },
      ],
    );
  }
  // A class with nothing of a definition's in it, whose parent isn't one.
  let panel = `export class Panel extends x { static icon = makeIcon(); }`;
  cases.push(
    [
      panel,
      undefined,
      { x: { ...card, isDefinition: false, end: 'non-realm' } },
    ],
    [
      `export class Panel extends x { «static icon = makeIcon();» }`,
      'non-literal-icon',
      {},
    ],
  );
  for (let [marked, code, found] of cases) {
    let { source, span } = unmark(`${IMPORTS}
      import { x, y } from './other';
      import * as ns from './other';
      ${marked}`);
    let targets = Object.fromEntries(
      Object.entries(found).map(([name, target]) => [
        `./other ${name}`,
        target,
      ]),
    );
    let messages = plugin.utils.withImportedTargets(targets, () =>
      lintAt('browser-fallback', source),
    );
    let name = `${marked} with ${JSON.stringify(found)}`;
    expect(
      messages.map(({ messageId, line, column, endLine, endColumn }) => ({
        messageId,
        line,
        column,
        endLine,
        endColumn,
      })),
      name,
    ).toEqual(code ? [{ messageId: code, ...span }] : []);
    expect(messages[0]?.message ?? '', name).not.toMatch(/\{\{|undefined/);
    if (code === 'derive-call-banned') {
      expect(messages[0].message).toContain(
        "In the helper `netOf`: A computed field can't call `now`",
      );
    }
  }
});

// What a formula computes for a card, run as the browser runs it: as JavaScript
// that calls `@cardstack/bxl`.
function evaluate(formula) {
  let scope = {
    ...bxlExports,
    ns: bxlExports,
    e: bxlExports.expr,
    b: bxlExports.bxl,
    netOf: bxlExports.fx`def netOf(amount): amount * 0.9;`,
  };
  let computeVia = new Function(...Object.keys(scope), `return ${formula}`)(
    ...Object.values(scope),
  );
  return computeVia.call({ price: 7 });
}

test('a fixed formula computes what it did before', () => {
  for (let { from, to, throws } of FIXED) {
    if (throws) {
      expect(() => evaluate(from), from).toThrow(throws);
      continue;
    }
    let value = evaluate(from);
    expect(value, from).not.toBe(null);
    expect(evaluate(to), to).toEqual(value);
  }
  // Values worked out by hand, so that both can't be wrong together.
  expect(evaluate(FIXED[0].to)).toBe(14);
  expect(evaluate(FIXED[2].to)).toBe('Costs 7');
  expect(evaluate('bxl.with({ netOf })`netOf(Price)`')).toBeCloseTo(6.3);
  expect(evaluate('bxl(jq`.price * 3`)')).toBe(21);
});

test('its severity follows the indexing stage', () => {
  let { source } = rejected('js-compute');
  // Unset and empty both mean the default, the shadow stage.
  expect(lintAt(undefined, source)).toEqual([]);
  expect(lintAt('', source)).toEqual([]);
  expect(lintAt('shadow', source)).toEqual([]);
  for (let [stage, severity] of [
    ['browser-fallback', 1],
    ['node-only', 2],
  ]) {
    let messages = lintAt(stage, source);
    expect(messages.map((m) => [m.messageId, m.severity])).toEqual([
      ['js-compute', severity],
    ]);
    expect(messages[0].message).toContain(
      'js-compute: https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#js-compute',
    );
  }
  expect(() => lintAt('stage-2', source)).toThrow(
    /INDEXING_STAGE is "stage-2"/,
  );
});

test('in a Node that cannot load the parser, it says so and other rules report', () => {
  let script = `
    const { Linter } = require('eslint');
    const plugin = require('./lib');
    const config = [
      { files: ['**/*.js'], ...plugin.configs.definitions },
      { rules: { 'no-debugger': 'error' } },
    ];
    // Twice, since the failure to load is remembered.
    const lint = () => new Linter().verify('debugger;', config, 'card.js');
    console.log(JSON.stringify([lint(), lint()]));
  `;
  let output = execFileSync(
    process.execPath,
    ['--no-experimental-strip-types', '-e', script],
    {
      cwd: path.join(__dirname, '../../..'),
      env: { ...process.env, INDEXING_STAGE: 'browser-fallback' },
      encoding: 'utf8',
    },
  );
  for (let messages of JSON.parse(output)) {
    expect(messages.map((m) => [m.ruleId, m.severity]).sort()).toEqual([
      ['@cardstack/boxel/definition-syntax', 1],
      ['no-debugger', 2],
    ]);
    expect(messages.find((m) => m.ruleId !== 'no-debugger').message).toContain(
      "Card definition syntax wasn't checked",
    );
  }
});
