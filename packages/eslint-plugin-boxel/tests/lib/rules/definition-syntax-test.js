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

// One module for each reason code, with « » around what the rule reports.
const REJECTED = {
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
  'bxl-options': `
    export class Survey extends CardDef {
      @field best = contains(NumberField, {
        computeVia: bxl(jq\`.scores | max\`, «{ memoize: false }»),
      });
    }`,
};

function positionAt(text, index) {
  let lines = text.slice(0, index).split('\n');
  return { line: lines.length, column: lines.at(-1).length + 1 };
}

function rejected(code) {
  let marked = IMPORTS + REJECTED[code];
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
        errors: [{ messageId: code, ...span }],
      };
    }),
  ],
});

test('every reason code the parser gives has a message and a case here', () => {
  expect(Object.keys(rule.meta.messages).sort()).toEqual(
    [...unreadReasons].sort(),
  );
  expect(Object.keys(REJECTED).sort()).toEqual([...unreadReasons].sort());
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
