import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import * as bxlModule from '@cardstack/bxl';
import 'decorator-transforms/globals';
import { Loader, VirtualNetwork } from '@cardstack/runtime-common';
import {
  convertModule,
  type LeftField,
} from '@cardstack/runtime-common/codemod/convert-module';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import { transpileJS } from '@cardstack/runtime-common/transpile';
import {
  HelperTranslator,
  type ModuleSource,
} from '@cardstack/runtime-common/translator/helpers';

const REALM = 'https://realm.example/';
const MODULE_URL = `${REALM}card.gts`;

async function moduleOf(source: string, url = MODULE_URL) {
  return { ir: await parseModuleIR(url, source), source };
}

// `others` are the realm's other modules, by specifier.
async function convert(source: string, others: Record<string, string> = {}) {
  let modules = new Map<string, ModuleSource>();
  for (let [specifier, other] of Object.entries(others)) {
    let url = new URL(specifier, MODULE_URL).href;
    modules.set(url, await moduleOf(other, url));
  }
  return await convertModule(
    await moduleOf(source),
    new HelperTranslator(async (specifier, from) =>
      specifier.startsWith('.')
        ? modules.get(new URL(specifier, from).href)
        : undefined,
    ),
  );
}

// Why each field is still JavaScript, with the text each reason points at.
function whyLeft(left: LeftField[], source: string) {
  return left.map((field) => [
    `${field.definition}.${field.field}`,
    field.why,
    ...(field.why === 'rejected'
      ? field.reasons.map(
          ({ code, span }) => `${code}: ${source.slice(span.start, span.end)}`,
        )
      : field.why === 'calls-helpers'
        ? field.helpers
        : []),
  ]);
}

// The computed fields of a module's `Sample` class, read from `card`. The
// module is compiled and loaded as the browser does it, over a card API that
// only keeps each field's `computeVia`.
async function valuesOf(source: string, card: object) {
  let computes: Record<string, () => unknown> = {};
  let contains = (_type: unknown, options?: { computeVia?: () => unknown }) =>
    options;
  let cardApi = {
    CardDef: class {},
    Component: class {},
    contains,
    containsMany: contains,
    field: (
      _target: object,
      name: string,
      { initializer }: { initializer(): ReturnType<typeof contains> },
    ) => {
      let computeVia = initializer()?.computeVia;
      if (computeVia) {
        computes[name] = computeVia;
      }
      return { value: undefined };
    },
  };
  let network = new VirtualNetwork();
  network.shimModule('@cardstack/base/card-api', cardApi);
  network.shimModule('@cardstack/base/string', { default: class {} });
  network.shimModule('@cardstack/bxl', bxlModule);
  network.shimModule('@ember/component', { setComponentTemplate: () => {} });
  network.shimModule('@ember/component/template-only', { default: () => {} });
  network.shimModule('@ember/template-factory', {
    createTemplateFactory: () => {},
  });
  let compiled = await transpileJS(source, '/card.gts');
  let loader = new Loader(
    async (request) => {
      let url = request instanceof Request ? request.url : String(request);
      // Everything else the fixtures import only has to exist.
      return new Response(
        url === MODULE_URL ? compiled : 'export const tones = [];',
        { headers: { 'content-type': 'text/javascript' } },
      );
    },
    network.resolveImport,
    { virtualNetwork: network },
  );
  await loader.import(MODULE_URL);
  return Object.fromEntries(
    Object.entries(computes).map(([name, computeVia]) => [
      name,
      computeVia.call(structuredClone(card)) ?? null,
    ]),
  );
}

const EVERY_FORM = `// The sample card. π
import {
  CardDef,
  Component,
  contains,
  field,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import type { Line } from './line'; // the lines
import { type Tone, tones } from './tone';

const Icon = <template><svg viewBox="0 0 1 1" ...attributes><path d="M0 0" /></svg></template>;

export class Sample extends CardDef {
  static displayName = "Sample"   // odd   formatting stays
  static icon = Icon;
  @field name = contains(StringField);

  // A method.
  @field title = contains(StringField, {
    description: 'shown as \`title\`',
    computeVia() {
      return \`\${this.name || 'Untitled'} costs $\${this.price}\`;
    },
  });
  @field label = contains(StringField, { computeVia: /* fixed */ () => 'a \`b\`' });
  @field total = contains(StringField, {
    computeVia: function (this: Sample) {
      return ((this.lines ?? []) as Line[]).reduce((sum: number, line: Line) => sum + line.price, 0);
    } as any,
    searchable: true,
  });
  @field first = contains(StringField, {
    'computeVia'(this: Sample) { return (this.lines?.[0] as { tone: Tone })?.tone; },
  });
  tone = tones[0];

  static isolated = class Isolated extends Component<typeof Sample> {
    <template><h1 class="t">{{@model.title}}</h1><style scoped>.t { color: red; }</style></template>
  };
}
<template>{{Icon}}</template>
`;

const EVERY_FORM_CONVERTED = `// The sample card. π
import {
  CardDef,
  Component,
  contains,
  field,
} from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import type { Line } from './line'; // the lines
import { tones } from './tone';
import { bxl, jq } from '@cardstack/bxl';

const Icon = <template><svg viewBox="0 0 1 1" ...attributes><path d="M0 0" /></svg></template>;

export class Sample extends CardDef {
  static displayName = "Sample"   // odd   formatting stays
  static icon = Icon;
  @field name = contains(StringField);

  // A method.
  @field title = contains(StringField, {
    description: 'shown as \`title\`',
    computeVia: bxl(jq\`"\\(js_string(if js_truthy(.name) then .name else "Untitled" end)) costs \\u0024\\(js_string(.price))"\`),
  });
  @field label = contains(StringField, { computeVia: /* fixed */ bxl(jq\`"a \\u0060b\\u0060"\`) });
  @field total = contains(StringField, {
    computeVia: bxl(jq\`reduce (if .lines == null then [] else .lines end)[] as $line (0; . as $sum | js_add($sum; $line.price))\`),
    searchable: true,
  });
  @field first = contains(StringField, {
    computeVia: bxl(jq\`(js_index(.lines; 0)).tone\`),
  });
  tone = tones[0];

  static isolated = class Isolated extends Component<typeof Sample> {
    <template><h1 class="t">{{@model.title}}</h1><style scoped>.t { color: red; }</style></template>
  };
}
<template>{{Icon}}</template>
`;

// A one-field module with the given imports before the class and code after.
function cardWith(imports: string, computeVia: string, after = '') {
  return `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
${imports}
export class Sample extends CardDef {
  @field a = contains(StringField, { ${computeVia} });
}
${after}`;
}
const JS = 'computeVia() { return this.n; }';

module(basename(import.meta.filename), function () {
  test('converts each form of body and changes nothing around it', async function (assert) {
    let { source, converted, left } = await convert(EVERY_FORM);
    assert.strictEqual(source, EVERY_FORM_CONVERTED);
    assert.deepEqual(left, []);
    assert.deepEqual(
      converted.map(({ definition, field, span }) => [
        definition,
        field,
        EVERY_FORM.slice(span.start, span.start + 12),
      ]),
      [
        ['Sample', 'title', 'computeVia()'],
        ['Sample', 'label', "() => 'a `b`"],
        ['Sample', 'total', 'function (th'],
        ['Sample', 'first', "'computeVia'"],
      ],
    );
  });

  test('a converted module computes what the JavaScript did', async function (assert) {
    let { source } = await convert(EVERY_FORM);
    for (let card of [
      {
        name: 'Tea',
        price: 3,
        lines: [{ price: 2, tone: 'red' }, { price: 5 }],
      },
      { name: '', price: 0, lines: [] },
      { name: null, price: '4', lines: null },
    ]) {
      let expected = await valuesOf(EVERY_FORM, card);
      assert.deepEqual(Object.keys(expected), [
        'title',
        'label',
        'total',
        'first',
      ]);
      assert.deepEqual(
        await valuesOf(source, card),
        expected,
        JSON.stringify(card),
      );
    }
  });

  test('a second run changes nothing', async function (assert) {
    let { source } = await convert(EVERY_FORM);
    assert.deepEqual(await convert(source), {
      source,
      converted: [],
      left: [],
    });
  });

  test('converts the fields it can and says why it left the others', async function (assert) {
    let source = cardWith(
      "import { slug, shout } from './text';",
      JS,
      `export class Other extends CardDef {
  @field b = contains(StringField, { computeVia() { return this.x.notAMethod() + Date.now(); } });
  @field c = contains(StringField, { computeVia() { return this.n * 2; } });
  @field d = contains(StringField, { computeVia: function () { return shout(this.x); } });
  @field e = contains(StringField, { computeVia: function () { return slug(this.x); } });
  @field f = contains(StringField, { computeVia: slug });
}
`,
    );
    let text = `export const shout = (s) => s + '!';
export const slug = (s) => s.notAMethod();`;
    let result = await convert(source, { './text': text });
    assert.strictEqual(
      result.source,
      source
        .replace(JS, 'computeVia: bxl(jq`.n`)')
        .replace(
          'computeVia() { return this.n * 2; }',
          'computeVia: bxl(jq`js_mul(.n; 2)`)',
        )
        .replace(
          "from './text';\n",
          "from './text';\nimport { bxl, jq } from '@cardstack/bxl';\n",
        ),
    );
    let { left } = result;
    let slug = left.find(({ field }) => field === 'e');
    let slugReasons = slug?.why === 'rejected' ? slug.reasons : [];
    assert.deepEqual(
      whyLeft(
        left.filter((field) => field !== slug),
        source,
      ),
      [
        [
          'Other.b',
          'rejected',
          'method-call: this.x.notAMethod()',
          'reads-clock: Date.now()',
        ],
        ['Other.d', 'calls-helpers', 'shout'],
        ['Other.f', 'rejected', 'not-a-function: slug'],
      ],
    );
    assert.deepEqual(
      slugReasons.map(({ code, span, at }) => [
        code,
        text.slice(span.start, span.end),
        at?.name,
      ]),
      [['method-call', 's.notAMethod()', 'slug']],
      "a helper's reason points into the helper's module",
    );
  });

  test('writes the constants a body reads into the formula, and removes their import', async function (assert) {
    let body = "computeVia() { return (LABELS[this.k] ?? '') + MARK; }";
    let after = "const MARK = '`${a}\\\\';";
    let { source, left } = await convert(
      cardWith("import { LABELS } from './labels';", body, after),
      { './labels': "export const LABELS = { a: 'A' };" },
    );
    assert.deepEqual(left, []);
    assert.notOk(source.includes('./labels'), source);
    assert.deepEqual(await valuesOf(source, { k: 'a' }), { a: 'A`${a}\\' });
  });

  // The imports before and after, and the formula's bindings when they aren't
  // `bxl` and `jq`.
  let imports: Record<
    string,
    {
      from: string;
      to: string;
      bxl?: string;
      jq?: string;
      body?: string;
      after?: string;
    }
  > = {
    'reuses bindings, aliased or not': {
      from: "import { bxl as formula, jq } from '@cardstack/bxl';",
      to: "import { bxl as formula, jq } from '@cardstack/bxl';",
      bxl: 'formula',
    },
    'reuses a namespace import': {
      from: "import * as B from '@cardstack/bxl';",
      to: "import * as B from '@cardstack/bxl';",
      bxl: 'B.bxl',
      jq: 'B.jq',
    },
    'extends an import on one line': {
      from: 'import { bxl, fx } from "@cardstack/bxl"',
      to: 'import { bxl, fx, jq } from "@cardstack/bxl"',
      after: 'export const twice = fx`def twice(n): n * 2;`;',
    },
    'extends an import on lines of its own': {
      from: "import {\n  bxl, // the tag\n  fx,\n} from '@cardstack/bxl';",
      to: "import {\n  bxl, // the tag\n  fx,\n  jq,\n} from '@cardstack/bxl';",
    },
    "doesn't extend a type import": {
      from: "import type { BxlHelper } from '@cardstack/bxl';",
      to: "import type { BxlHelper } from '@cardstack/bxl';\nimport { bxl, jq } from '@cardstack/bxl';",
    },
    "doesn't extend an import whose names all go": {
      from: "import { type BxlHelper } from '@cardstack/bxl';\nimport './setup';",
      to: "import './setup';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as BxlHelper; }',
    },
    "writes a new import as the module's others are, past a comment": {
      from: 'import "./setup" // first',
      to: 'import "./setup" // first\nimport { bxl, jq } from "@cardstack/bxl"',
    },
    'picks a free name when one is taken': {
      from: "import jq from './jq';",
      to: "import jq from './jq';\nimport { bxl as bxl2, jq as jq3 } from '@cardstack/bxl';",
      bxl: 'bxl2',
      jq: 'jq3',
      after: 'const bxl = 1, jq2 = <template><jq /></template>;',
    },
    'removes names from either end and the middle of a list': {
      from: "import { type A, b, type C, d, type E } from './x';",
      to: "import { b, d } from './x';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as A | C | E; }',
    },
    'removes a default beside names, and names beside a default': {
      from: "import A, { b } from './x';\nimport c, { D, E, } from './y';",
      to: "import { b } from './x';\nimport c from './y';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as A | D | E; }',
    },
    'removes a default or a namespace beside the other': {
      from: "import A, * as b from './x';\nimport c, * as D from './y';",
      to: "import * as b from './x';\nimport c from './y';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as A | D.X; }',
    },
    'extends an import past a comment after its last name': {
      from: "import {\n  fx, // readable }\n} from '@cardstack/bxl';",
      to: "import {\n  fx, // readable }\n  bxl,\n  jq,\n} from '@cardstack/bxl';",
    },
    'extends an import past a comment with no comma before it': {
      from: "import { fx // readable\n} from '@cardstack/bxl';",
      to: "import { fx, // readable\n  bxl,\n  jq\n} from '@cardstack/bxl';",
    },
    'keeps the first and last names with comments beside them': {
      from: "import {\n  // about A\n  A,\n  b,\n  C, // about C\n} from './x';",
      to: "import {\n  // about A\n  A,\n  b,\n  C, // about C\n} from './x';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as A | C; }',
    },
    'keeps a name with a comment beside it': {
      from: "import { b, /* about C */ C } from './x';",
      to: "import { b, /* about C */ C } from './x';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as C; }',
    },
    'keeps an import with a comment in it or after it, and a comment above one':
      {
        from: "import { /* about A */ A } from './a';\nimport { B /* b */ as C } from './b';\nimport { D } from './d'; // d\n// about E\nimport { E } from './e';",
        to: "import { /* about A */ A } from './a';\nimport { B /* b */ as C } from './b';\nimport { D } from './d'; // d\nimport { bxl, jq } from '@cardstack/bxl';\n// about E",
        body: 'computeVia() { return this.n as A | C | D | E; }',
      },
    'keeps an import that a type or a template still uses, or nothing did': {
      from: "import { A } from './a';\nimport { B } from './b';\nimport { C } from './c';",
      to: "import { A } from './a';\nimport { B } from './b';\nimport { C } from './c';\nimport { bxl, jq } from '@cardstack/bxl';",
      body: 'computeVia() { return this.n as A | B; }',
      after: 'type X = A;\n<template><B /></template>',
    },
  };
  for (let [
    name,
    { from, to, bxl = 'bxl', jq = 'jq', body = JS, after },
  ] of Object.entries(imports)) {
    test(name, async function (assert) {
      let { source, left } = await convert(cardWith(from, body, after));
      assert.strictEqual(
        source,
        cardWith(to, `computeVia: ${bxl}(${jq}\`.n\`)`, after),
      );
      assert.deepEqual(left, []);
    });
  }

  for (let [name, from, to] of [
    [
      'block comments',
      'computeVia(/* no input */) { /* the count */ return this.n; }',
      'computeVia: /* no input */ /* the count */ bxl(jq`.n`)',
    ],
    [
      "a method's line comments",
      'computeVia() {\n      // One.\n      return this.n; // Two.\n    }',
      'computeVia:\n    // One.\n    // Two.\n    bxl(jq`.n`)',
    ],
    [
      "a function's line comment",
      'computeVia: /* fixed */ function () {\n      // One.\n      return this.n;\n    }',
      'computeVia: /* fixed */\n    // One.\n    bxl(jq`.n`)',
    ],
    [
      'the comments of a function on a line of its own',
      'computeVia:\n      function () {\n        // One.\n        return this.n;\n      }',
      'computeVia:\n      // One.\n      bxl(jq`.n`)',
    ],
    [
      'no directive to a tool',
      'computeVia() {\n      // @ts-expect-error untyped\n      return this.n; /* eslint-disable-line */\n    }',
      'computeVia: bxl(jq`.n`)',
    ],
  ]) {
    test(`moves out of a body ${name}`, async function (assert) {
      let { source, left } = await convert(cardWith("import './x';", from));
      let imports = "import './x';\nimport { bxl, jq } from '@cardstack/bxl';";
      assert.strictEqual(source, cardWith(imports, to));
      assert.deepEqual(left, []);
    });
  }

  test("doesn't use a binding that the class's own name hides", async function (assert) {
    for (let [imports, name] of [
      ["import { bxl, jq } from '@cardstack/bxl';", 'jq'],
      ["import * as B from '@cardstack/bxl';", 'B'],
    ]) {
      let source = cardWith(imports, JS).replace(
        'export class Sample',
        `export const Sample = class ${name}`,
      );
      let { source: output, converted } = await convert(source);
      assert.strictEqual(converted.length, 1);
      assert.deepEqual(await valuesOf(output, { n: 3 }), { a: 3 });
    }
  });

  test('keeps CRLF line endings', async function (assert) {
    let crlf = (source: string) => source.replaceAll('\n', '\r\n');
    let { source } = await convert(crlf(EVERY_FORM));
    assert.strictEqual(source, crlf(EVERY_FORM_CONVERTED));
  });

  test('names the class of a value a body builds and keeps its import', async function (assert) {
    let money = `import { FieldDef } from '@cardstack/base/card-api';
export class Money extends FieldDef {}
export const unused = 1;`;
    let source = `import { CardDef, contains, containsMany, field } from '@cardstack/base/card-api';
import { Money as Price, unused } from './money';
import * as m from './money';

export class Sample extends CardDef {
  @field price = contains(Price, {
    computeVia: function (this: Sample) {
      return new Price({ amount: this.amount });
    },
  });
  @field parts = containsMany(m.Money, {
    computeVia: function (this: Sample) {
      return this.parts.map((n: typeof unused) => new m.Money({ amount: n }));
    },
  });
  @field total = contains(Price, {
    computeVia: function (this: Sample) {
      return { amount: this.amount };
    },
  });
}
`;
    let result = await convert(source, { './money': money });
    assert.deepEqual(result.left, []);
    assert.strictEqual(
      result.source,
      `import { CardDef, contains, containsMany, field } from '@cardstack/base/card-api';
import { Money as Price } from './money';
import * as m from './money';
import { bxl, jq } from '@cardstack/bxl';

export class Sample extends CardDef {
  @field price = contains(Price, {
    computeVia: bxl(jq\`{ amount: .amount }\`, { as: Price }),
  });
  @field parts = containsMany(m.Money, {
    computeVia: bxl(jq\`if .parts == null then null else [.parts[] as $n | { amount: $n }] end\`, { as: m.Money }),
  });
  @field total = contains(Price, {
    computeVia: bxl(jq\`{ amount: .amount }\`, { as: Price }),
  });
}
`,
    );
    let again = await convert(result.source, { './money': money });
    assert.strictEqual(again.source, result.source);
    assert.deepEqual(again.converted, []);
  });

  test('leaves only the field whose class a class expression hides', async function (assert) {
    let result = await convert(
      `import { CardDef, FieldDef, contains, field } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
import { Fee } from './money';
class Money extends FieldDef {}
export const Local = class Money extends CardDef {
  @field a = contains(Money, { computeVia() { return new Money(); } });
  @field b = contains(StringField, { computeVia() { return this.n; } });
};
export const Imported = class Fee extends CardDef {
  @field c = contains(Fee, { computeVia() { return new Fee(); } });
};
export class Sample extends CardDef {
  @field d = contains(Money, { computeVia() { return new Money(); } });
}
`,
      {
        './money': `import { FieldDef } from '@cardstack/base/card-api';
export class Fee extends FieldDef {}`,
      },
    );
    assert.deepEqual(
      result.left.map(({ field, why }) => [field, why]),
      [
        ['a', 'class-name-hidden'],
        ['c', 'class-name-hidden'],
      ],
    );
    assert.deepEqual(
      result.converted.map(({ field }) => field),
      ['b', 'd'],
    );
  });

  test("leaves the module alone when a class doesn't read back", async function (assert) {
    let source = cardWith('', JS);
    let result = await convertModule(await moduleOf(source), {
      translateComputeVia: async () => ({
        status: 'translated',
        // The module imports the name, so it reads back as the import.
        formula: {
          mode: 'jq',
          source: '.n',
          as: { kind: 'local', name: 'StringField' },
        },
        helpers: {},
      }),
    });
    assert.strictEqual(result.source, source);
    assert.deepEqual(
      result.left.map(({ field, why }) => [field, why]),
      [['a', 'read-back-failed']],
    );
  });

  test("leaves the module alone when a field doesn't read back", async function (assert) {
    let source = cardWith(
      '',
      JS,
      `export class Other extends CardDef {
  @field b = contains(StringField, { computeVia() { return this.m; } });
}`,
    );
    for (let [formula, failed] of [
      // Reads back as another formula, and as a module that doesn't parse.
      ['.n` + `', ['read-back-failed', 'module-unchanged']],
      ['.n`', ['read-back-failed', 'read-back-failed']],
    ] as const) {
      let result = await convertModule(await moduleOf(source), {
        translateComputeVia: async (body) => ({
          status: 'translated',
          formula: {
            mode: 'jq',
            source: body.includes('this.n') ? formula : '.m',
          },
          helpers: {},
        }),
      });
      assert.strictEqual(result.source, source);
      assert.deepEqual(result.converted, []);
      assert.deepEqual(
        result.left.map(({ field, why }) => [field, why]),
        [
          ['a', failed[0]],
          ['b', failed[1]],
        ],
      );
    }
  });

  test("leaves a module that doesn't parse as it is", async function (assert) {
    let source = 'export class {';
    assert.deepEqual(await convert(source), {
      source,
      converted: [],
      left: [],
    });
  });
});
