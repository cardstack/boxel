import QUnit from 'qunit';
const { module, test } = QUnit;
import { basename } from 'path';
import * as bxlModule from '@cardstack/bxl';
import 'decorator-transforms/globals';
import { Loader, VirtualNetwork } from '@cardstack/runtime-common';
import {
  convertModules,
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

type Modules = Record<string, string>;

// Reads modules given by URL, or by specifier from the card's module.
async function translatorOver(others: Modules) {
  let modules = new Map<string, ModuleSource>();
  for (let [specifier, other] of Object.entries(others)) {
    let url = new URL(specifier, MODULE_URL).href;
    modules.set(url, await moduleOf(other, url));
  }
  return new HelperTranslator(async (specifier, from) =>
    /^([./]|https:)/.test(specifier)
      ? modules.get(new URL(specifier, from).href)
      : undefined,
  );
}

const realmOf = (url: string) => new URL('.', url).href;
const canWrite = () => true;

async function convert(source: string, others: Modules = {}) {
  let [{ source: output, converted, left }, ...rest] = await convertModules(
    [await moduleOf(source)],
    await translatorOver({ [MODULE_URL]: source, ...others }),
    realmOf,
    canWrite,
  );
  return { source: output, converted, left, others: rest };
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
      : field.why === 'module-not-writable'
        ? field.functions.map(({ module, name }) => `${name} in ${module}`)
        : 'modules' in field
          ? field.modules
          : []),
  ]);
}

// The computed fields of a module's `Sample` class, read from `card`. The
// module is compiled and loaded as the browser does it, over a card API that
// only keeps each field's `computeVia`.
async function valuesOf(source: string, card: object, others: Modules = {}) {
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
  let compiled = new Map<string, string>();
  for (let [specifier, module] of Object.entries({
    [MODULE_URL]: source,
    ...others,
  })) {
    let url = new URL(specifier, MODULE_URL).href;
    compiled.set(url, await transpileJS(module, '/module.gts'));
  }
  let loader = new Loader(
    async (request) => {
      let url = request instanceof Request ? request.url : String(request);
      // Everything else the fixtures import only has to exist.
      return new Response(compiled.get(url) ?? 'export const tones = [];', {
        headers: { 'content-type': 'text/javascript' },
      });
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
      others: [],
    });
  });

  test('converts the fields it can and says why it left the others', async function (assert) {
    let source = cardWith(
      "import { slug } from './text';",
      JS,
      `export class Other extends CardDef {
  @field b = contains(StringField, { computeVia() { return this.x.notAMethod() + Date.now(); } });
  @field c = contains(StringField, { computeVia() { return this.n * 2; } });
  @field e = contains(StringField, { computeVia: function () { return slug(this.x); } });
  @field f = contains(StringField, { computeVia: slug });
}
`,
    );
    let text = `export const slug = (s) => s.notAMethod();`;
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
    'replaces the names of an import when they all go': {
      from: "import { type BxlHelper } from '@cardstack/bxl';\nimport './setup';",
      to: "import { bxl, jq } from '@cardstack/bxl';\nimport './setup';",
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

  test('passes a helper to a formula that builds a value', async function (assert) {
    let result = await convert(
      `import { CardDef, contains, field } from '@cardstack/base/card-api';
import { Money, half } from './money';
export class Sample extends CardDef {
  @field price = contains(Money, {
    computeVia() { return new Money({ amount: half(this.n) }); },
  });
}
`,
      {
        './money': `import { FieldDef } from '@cardstack/base/card-api';
export class Money extends FieldDef {}
export function half(n) { return (n ?? 0) / 2; }
`,
      },
    );
    assert.deepEqual(result.left, []);
    assert.strictEqual(
      result.source,
      `import { CardDef, contains, field } from '@cardstack/base/card-api';
import { Money, helper_half } from './money';
import { bxl, jq } from '@cardstack/bxl';
export class Sample extends CardDef {
  @field price = contains(Money, {
    computeVia: bxl.with({ helper_half })(jq\`{ amount: (helper_half(.n)) }\`, { as: Money }),
  });
}
`,
    );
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
    let translator = await translatorOver({});
    translator.translateComputeVia = async () => ({
      status: 'translated',
      // The module imports the name, so it reads back as the import.
      formula: {
        mode: 'jq',
        source: '.n',
        as: { kind: 'local', name: 'StringField' },
      },
      helpers: {},
      constants: [],
      differences: [],
    });
    let [result] = await convertModules(
      [await moduleOf(source)],
      translator,
      realmOf,
      canWrite,
    );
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
      let translator = await translatorOver({});
      translator.translateComputeVia = async (body) => ({
        status: 'translated',
        formula: {
          mode: 'jq',
          source: body.includes('this.n') ? formula : '.m',
        },
        helpers: {},
        constants: [],
        differences: [],
      });
      let [result] = await convertModules(
        [await moduleOf(source)],
        translator,
        realmOf,
        canWrite,
      );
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
      others: [],
    });
  });

  // Converts a card and the modules its helpers are in, checks what every
  // module becomes, and that the card still computes what it did.
  async function convertsHelpers(
    assert: Assert,
    {
      card,
      others = {},
      to,
      othersTo = {},
      inputs,
    }: {
      card: string;
      others?: Modules;
      to: string;
      othersTo?: Modules;
      inputs: object[];
    },
  ) {
    let result = await convert(card, others);
    assert.deepEqual(result.left, []);
    assert.strictEqual(result.source, to);
    assert.deepEqual(
      Object.fromEntries(
        result.others.map(({ moduleURL, source }) => [moduleURL, source]),
      ),
      Object.fromEntries(
        Object.entries(othersTo).map(([specifier, source]) => [
          new URL(specifier, MODULE_URL).href,
          source,
        ]),
      ),
    );
    let after = { ...others, ...othersTo };
    for (let input of inputs) {
      let expected = await valuesOf(card, input, others);
      assert.true(Object.keys(expected).length > 0);
      assert.deepEqual(
        await valuesOf(result.source, input, after),
        expected,
        JSON.stringify(input),
      );
    }
    let again = await convert(result.source, after);
    assert.strictEqual(again.source, result.source, 'a second run: the card');
    assert.deepEqual(again.others, [], 'a second run: the other modules');
    return result;
  }

  const HEAD = `import { CardDef, field, contains } from '@cardstack/base/card-api';
import StringField from '@cardstack/base/string';
`;
  const BXL = "import { bxl, jq } from '@cardstack/bxl';\n";
  const NOTE =
    '// The BXL form of twice, for computed fields. Change both together.\n';
  const TWICE = 'jq`def helper_twice($n): js_mul($n; 2);`;';

  test('adds a helper beside a function above the card, and above the card for one below it', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}
// Doubles.
export function twice(n: number) {
  return n * 2;
}
export const next = (n: number) => n + 1; // one more

// The card.
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
  @field b = contains(StringField, { computeVia() { return next(this.n) + third(this.n); } });
}

export const third = (n: number) => n / 3;
`,
      to: `${HEAD}${BXL}
// Doubles.
export function twice(n: number) {
  return n * 2;
}

// The BXL form of twice, for computed fields. Change both together.
export const helper_twice = ${TWICE}
export const next = (n: number) => n + 1; // one more
// The BXL form of next, for computed fields. Change both together.
export const helper_next = jq\`def helper_next($n): js_add($n; 1);\`;

// The BXL form of third, for computed fields. Change both together.
export const helper_third = jq\`def helper_third($n): js_div($n; 3);\`;

// The card.
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_twice })(jq\`helper_twice(.n)\`) });
  @field b = contains(StringField, { computeVia: bxl.with({ helper_next, helper_third })(jq\`js_add(helper_next(.n); helper_third(.n))\`) });
}

export const third = (n: number) => n / 3;
`,
      inputs: [{ n: 6 }, { n: '3' }],
    });
  });

  test('replaces a function that only what it converts used', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}import type { Line } from './line';

// The count of a line.
const count = (line: Line) => /* whole */ line.count;

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return price(this.line); } });
}

// What a line costs.
function price(line: Line) {
  // Before tax.
  return line.each * count(line);
} // in cents

export class Other extends CardDef {}

const shown = (n: number) => n;
function last(line: Line) { return shown(line.count); }
export class Third extends CardDef {
  @field b = contains(StringField, { computeVia() { return last(this.line) + tail(1); } });
  static isolated = <template>{{shown 1}}</template>;
}

const tail = (n: number) => n;
`,
      to: `${HEAD}${BXL}
// The count of a line.
/* whole */
export const helper_count = jq\`def helper_count($line): $line.count;\`;

// What a line costs.
// Before tax.
export const helper_price = jq\`def helper_price($line): js_mul($line.each; helper_count($line));\`; // in cents

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_price, helper_count })(jq\`helper_price(.line)\`) });
}

export class Other extends CardDef {}

const shown = (n: number) => n;
// The BXL form of shown, for computed fields. Change both together.
export const helper_shown = jq\`def helper_shown($n): $n;\`;
export const helper_last = jq\`def helper_last($line): helper_shown($line.count);\`;
export const helper_tail = jq\`def helper_tail($n): $n;\`;

export class Third extends CardDef {
  @field b = contains(StringField, { computeVia: bxl.with({ helper_last, helper_shown, helper_tail })(jq\`js_add(helper_last(.line); helper_tail(1))\`) });
  static isolated = <template>{{shown 1}}</template>;
}
`,
      inputs: [{ line: { each: 4, count: 3 } }],
    });
  });

  test('writes no helper for a comparator, only for what its keys call', async function (assert) {
    let sorts = `export const rankOf = (p) => p.rank ?? 9;
export const byRank = (a, b) => rankOf(a) - rankOf(b);
`;
    let source = cardWith(
      `import { byRank } from './sorts';
const byName = (a, b) => a.name.localeCompare(b.name);
`,
      'computeVia() { return [...this.items].sort(byRank)[0].name + [...this.items].sort(byName)[0].name; }',
    );
    let result = await convert(source, { './sorts': sorts });
    assert.deepEqual(result.left, []);
    assert.strictEqual(
      result.source,
      cardWith(
        `import { helper_rankOf } from './sorts';
import { bxl, jq } from '@cardstack/bxl';`,
        `computeVia: bxl.with({ helper_rankOf })(jq\`${result.converted[0].formula}\`)`,
      ),
    );
    let [other] = result.others;
    assert.strictEqual(
      other.source,
      `import { jq } from '@cardstack/bxl';

${sorts.replace(
  '\n',
  `
// The BXL form of rankOf, for computed fields. Change both together.
export const helper_rankOf = jq\`def helper_rankOf($p): if $p.rank == null then 9 else $p.rank end;\`;
`,
)}`,
    );
    let card = { items: [{ name: 'b', rank: 1 }, { name: 'a' }] };
    assert.deepEqual(
      await valuesOf(result.source, card, { './sorts': other.source }),
      await valuesOf(source, card, { './sorts': sorts }),
    );
  });

  test('keeps a function that a body left as JavaScript calls', async function (assert) {
    let source = `${HEAD}const twice = (n) => n * 2;
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
  @field b = contains(StringField, { computeVia() { return twice(Date.now()); } });
}
`;
    let result = await convert(source);
    assert.strictEqual(
      result.source,
      source
        .replace(HEAD, HEAD + BXL)
        .replace(
          'n * 2;\n',
          `n * 2;\n${NOTE}export const helper_twice = ${TWICE}\n`,
        )
        .replace(
          'computeVia() { return twice(this.n); }',
          'computeVia: bxl.with({ helper_twice })(jq`helper_twice(.n)`)',
        ),
    );
    assert.deepEqual(whyLeft(result.left, source), [
      ['Sample.b', 'rejected', 'reads-clock: Date.now()'],
    ]);
    // Once nothing calls the function, it goes, and so does the note about it.
    let edited = result.source.replace('Date.now()', '3');
    let again = await convert(edited);
    assert.strictEqual(
      again.source,
      edited
        .replace(`const twice = (n) => n * 2;\n${NOTE}`, '')
        .replace(
          'computeVia() { return twice(3); }',
          'computeVia: bxl.with({ helper_twice })(jq`helper_twice(3)`)',
        ),
    );
  });

  test('exports a helper from the module that declares it, and imports it from there', async function (assert) {
    let result = await convertsHelpers(assert, {
      card: `${HEAD}import { net as netOf, untaxed } from './lib/index';
import * as text from './text';
import half from './half';

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return netOf(this.n); } });
  @field b = contains(StringField, { computeVia() { return text.shout(half(this.n)); } });
  untaxed = untaxed;
}
`,
      others: {
        './lib/index':
          "export { net } from '../money';\nexport const untaxed = true;\n",
        './money': `import { jq as raw } from '@cardstack/bxl';
import { cents } from './lib/cents';
import { type Rate } from './rate';

export const twice = raw\`def twice(n): n * 2;\`;
const TAX = 5;
export function net(n: number, rate?: Rate) { return cents(n) - 5; }`,
        './lib/cents': `// @ts-nocheck

/** To cents. */
export const cents = (n) => n * 100;
`,
        './text': "export const shout = (s) => s + '!';\n",
        './half': 'export default (n) => n / 2;\n',
      },
      to: `${HEAD}import { untaxed } from './lib/index';
import * as text from './text';
import { helper_default } from './half';
import { bxl, jq } from '@cardstack/bxl';
import { helper_net } from './money';
import { helper_cents } from './lib/cents';

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_net, helper_cents })(jq\`helper_net(.n; null)\`) });
  @field b = contains(StringField, { computeVia: bxl.with({ helper_default, helper_shout: text.helper_shout })(jq\`helper_shout(helper_default(.n))\`) });
  untaxed = untaxed;
}
`,
      othersTo: {
        './money': `import { jq as raw } from '@cardstack/bxl';
import { cents } from './lib/cents';
import { type Rate } from './rate';

export const twice = raw\`def twice(n): n * 2;\`;
const TAX = 5;
export function net(n: number, rate?: Rate) { return cents(n) - 5; }
// The BXL form of net, for computed fields. Change both together.
export const helper_net = raw\`def helper_net($n; $rate): js_sub(helper_cents($n); 5);\`;`,
        './lib/cents': `// @ts-nocheck

import { jq } from '@cardstack/bxl';

/** To cents. */
export const cents = (n) => n * 100;
// The BXL form of cents, for computed fields. Change both together.
export const helper_cents = jq\`def helper_cents($n): js_mul($n; 100);\`;
`,
        './text': `import { jq } from '@cardstack/bxl';

export const shout = (s) => s + '!';
// The BXL form of shout, for computed fields. Change both together.
export const helper_shout = jq\`def helper_shout($s): js_add($s; "!");\`;
`,
        './half': `import { jq } from '@cardstack/bxl';

export default (n) => n / 2;
// The BXL form of the default export, for computed fields. Change both together.
export const helper_default = jq\`def helper_default($n): js_div($n; 2);\`;
`,
      },
      inputs: [{ n: 4 }],
    });
    assert.deepEqual(
      result.converted.map(({ field, helpers }) => [field, helpers]),
      [
        ['a', ['helper_net', 'helper_cents']],
        ['b', ['helper_default', 'helper_shout']],
      ],
    );
  });

  test('says which realm each module is in and which must be written first', async function (assert) {
    let card = `${HEAD}import { twice } from 'https://other.example/math/twice';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
}
`;
    let others = {
      'https://other.example/math/twice':
        "import { double } from '../double';\nexport const twice = (n) => double(n);\n",
      'https://other.example/double': 'export const double = (n) => n * 2;\n',
    };
    let first = await convertModules(
      [await moduleOf(card)],
      await translatorOver(others),
      realmOf,
      canWrite,
    );
    assert.deepEqual(
      first.map(({ moduleURL, realm, helpers, needs }) => ({
        moduleURL,
        realm,
        helpers,
        needs,
      })),
      [
        {
          moduleURL: MODULE_URL,
          realm: REALM,
          helpers: [],
          needs: Object.keys(others),
        },
        {
          moduleURL: 'https://other.example/math/twice',
          realm: 'https://other.example/math/',
          helpers: ['helper_twice'],
          needs: [],
        },
        {
          moduleURL: 'https://other.example/double',
          realm: 'https://other.example/',
          helpers: ['helper_double'],
          needs: [],
        },
      ],
    );
    let written = Object.fromEntries(
      first.slice(1).map(({ moduleURL, source }) => [moduleURL, source]),
    );
    let [second, ...rest] = await convertModules(
      [await moduleOf(card)],
      await translatorOver(written),
      realmOf,
      canWrite,
    );
    assert.strictEqual(second.source, first[0].source);
    assert.true(
      second.source.includes(
        "import { helper_double } from 'https://other.example/double';",
      ),
    );
    assert.deepEqual([second.needs, rest], [[], []]);
    assert.deepEqual(
      await valuesOf(second.source, { n: 3 }, written),
      await valuesOf(card, { n: 3 }, others),
    );
  });

  test('passes a helper through a binding of another name when its own is taken', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}import { fmt as other } from './text';
import * as math from './math';
const fmt = (s) => s + 1;
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return fmt(this.n); } });
  @field b = contains(StringField, { computeVia() { return other(this.n); } });
  @field c = contains(StringField, { computeVia() { return math.twice(this.n); } });
  shown = math;
}
`,
      others: {
        './text': "import './setup';\nexport const fmt = (s) => s + 2;\n",
        './math': "import './setup';\nexport const twice = (n) => n * 2;\n",
      },
      to: `${HEAD}import { helper_fmt as helper_fmt2 } from './text';
import * as math from './math';
${BXL}export const helper_fmt = jq\`def helper_fmt($s): js_add($s; 1);\`;
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_fmt })(jq\`helper_fmt(.n)\`) });
  @field b = contains(StringField, { computeVia: bxl.with({ helper_fmt: helper_fmt2 })(jq\`helper_fmt(.n)\`) });
  @field c = contains(StringField, { computeVia: bxl.with({ helper_twice: math.helper_twice })(jq\`helper_twice(.n)\`) });
  shown = math;
}
`,
      othersTo: {
        './text': `import './setup';
import { jq } from '@cardstack/bxl';
export const fmt = (s) => s + 2;
// The BXL form of fmt, for computed fields. Change both together.
export const helper_fmt = jq\`def helper_fmt($s): js_add($s; 2);\`;
`,
        './math': `import './setup';
import { jq } from '@cardstack/bxl';
export const twice = (n) => n * 2;
// The BXL form of twice, for computed fields. Change both together.
export const helper_twice = ${TWICE}
`,
      },
      inputs: [{ n: 4 }],
    });
  });

  test('moves a helper that is there already above a card that now needs it', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}${BXL}
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
}

const twice = (n) => n * 2;
export const helper_twice = ${TWICE}

export class Other extends CardDef {
  @field b = contains(StringField, { computeVia: bxl.with({ helper_twice })(jq\`helper_twice(.n)\`) });
}
`,
      to: `${HEAD}${BXL}
export const helper_twice = ${TWICE}

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_twice })(jq\`helper_twice(.n)\`) });
}

export class Other extends CardDef {
  @field b = contains(StringField, { computeVia: bxl.with({ helper_twice })(jq\`helper_twice(.n)\`) });
}
`,
      inputs: [{ n: 4 }],
    });
  });

  test("leaves every caller of a helper it can't translate as it is", async function (assert) {
    let source = `${HEAD}import { when } from './time';
const label = (n) => when(n) + '!';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return label(this.n); } });
  @field b = contains(StringField, { computeVia() { return when(this.n); } });
}
`;
    let time = 'export const when = (n) => n + Date.now();\n';
    let result = await convert(source, { './time': time });
    assert.strictEqual(result.source, source);
    assert.deepEqual(result.others, []);
    assert.deepEqual(
      result.left.map((left) => [
        left.field,
        left.why === 'rejected' &&
          left.reasons.map(({ code, at }) => [code, at?.name]),
      ]),
      [
        ['a', [['reads-clock', 'when']]],
        ['b', [['reads-clock', 'when']]],
      ],
    );
  });

  test("leaves a field whose helper's module imports the card's back", async function (assert) {
    let source = `${HEAD}import { label } from './label';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return label(this.n); } });
  @field b = contains(StringField, { computeVia() { return this.n; } });
}
`;
    for (let [label, isCycle] of [
      [
        "import { Sample } from './card.gts';\nexport const type = () => Sample;",
        true,
      ],
      ["import './index';", true],
      ["import type { Sample } from './card.gts';", false],
      [
        "import { Sample } from './card.gts';\nexport type Mine = Sample;",
        false,
      ],
    ] as const) {
      let result = await convert(source, {
        './label': `${label}\nexport const label = (n) => n + '!';\n`,
        './index': "export { Sample } from './card.gts';",
      });
      assert.deepEqual(
        whyLeft(result.left, source),
        isCycle ? [['Sample.a', 'import-cycle', `${REALM}label`]] : [],
        label,
      );
      assert.strictEqual(result.converted.length, isCycle ? 1 : 2, label);
    }
  });

  test("doesn't count a module's type-only exports as loading the card's", async function (assert) {
    let source = `${HEAD}import { label } from './label';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return label(this.n); } });
}
`;
    for (let line of [
      "export { type Sample } from './card.gts';",
      "import { Sample } from './card.gts';\nexport type { Sample };",
      "import { Sample } from './card.gts';\nexport { type Sample };",
    ]) {
      let { left } = await convert(source, {
        './label': `${line}\nexport const label = (n) => n + '!';\n`,
      });
      assert.deepEqual(left, [], line);
    }
  });

  test('gives each helper its own copy of the constants it reads', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}import { LABELS, RATES } from './tables';
import { priced } from './price';

const MARK = '!';
const label = (kind) => (LABELS[kind] ?? '-') + MARK;

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return label(this.kind) + priced(this.kind, this.n); } });
  rates = RATES;
}
`,
      others: {
        './tables': `export const LABELS = { a: 'A' };
export const RATES = { a: 2 };
`,
        './price': `import { RATES } from './tables';
export const priced = (kind, n) => (RATES[kind] ?? 1) * n;
`,
      },
      to: `${HEAD}import { RATES } from './tables';
import { helper_priced } from './price';
import { bxl, jq } from '@cardstack/bxl';

const MARK = '!';
export const helper_label = jq\`def helper_label($kind): {"a": "A"} as $LABELS | js_add(((js_index($LABELS; $kind)) as $value | if $value == null then "-" else $value end); "!");\`;

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_label, helper_priced })(jq\`js_add(helper_label(.kind); helper_priced(.kind; .n))\`) });
  rates = RATES;
}
`,
      othersTo: {
        './price': `import { RATES } from './tables';
import { jq } from '@cardstack/bxl';
export const priced = (kind, n) => (RATES[kind] ?? 1) * n;
// The BXL form of priced, for computed fields. Change both together. It holds the values of RATES.
export const helper_priced = jq\`def helper_priced($kind; $n): {"a": 2} as $RATES | js_mul(((js_index($RATES; $kind)) as $value | if $value == null then 1 else $value end); $n);\`;
`,
      },
      inputs: [
        { kind: 'a', n: 3 },
        { kind: 'gone', n: 3 },
      ],
    });
  });

  test("leaves a field that needs a helper added to a module it can't write", async function (assert) {
    let source = `${HEAD}import { twice } from 'https://other.example/math';
import { half } from './half';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
  @field b = contains(StringField, { computeVia() { return half(this.n); } });
}
`;
    let math = 'https://other.example/math';
    let twice = 'export const twice = (n) => n * 2;\n';
    // The other realm's module loads the card's through one of its own.
    let half = `import { Theme } from 'https://other.example/theme';
export const theme = () => Theme;
export const half = (n) => n / 2;
`;
    let theme = `import { Sample } from '${MODULE_URL}';
export const Theme = () => Sample;
`;
    let leftWith = async (mathSource: string) => {
      let [{ left }] = await convertModules(
        [await moduleOf(source)],
        await translatorOver({
          [MODULE_URL]: source,
          [math]: mathSource,
          './half': half,
          'https://other.example/theme': theme,
        }),
        realmOf,
        (url) => realmOf(url) === REALM,
      );
      return whyLeft(left, source);
    };
    let cycle = ['Sample.b', 'import-cycle', `${REALM}half`];
    assert.deepEqual(await leftWith(twice), [
      ['Sample.a', 'module-not-writable', `twice in ${math}`],
      cycle,
    ]);
    assert.deepEqual(
      await leftWith(`${BXL}${twice}export const helper_twice = ${TWICE}\n`),
      [cycle],
      'a helper that is there already is used',
    );
  });

  test("passes a helper that the card's own class name doesn't hide", async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}export const twice = (n) => n * 2;
export const Sample = class helper_twice extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
};
`,
      to: `${HEAD}${BXL}export const twice = (n) => n * 2;
// The BXL form of twice, for computed fields. Change both together.
export const helper_twice_2 = jq\`def helper_twice_2($n): js_mul($n; 2);\`;
export const Sample = class helper_twice extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_twice_2 })(jq\`helper_twice_2(.n)\`) });
};
`,
      inputs: [{ n: 4 }],
    });
  });

  test('removes a directive with the function it is about, and nothing that only shares a name', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}import { rate } from './rate';

// Kept for later.
function total(n) { return n; }

// Doubles.
// @ts-expect-error untyped
const twice = (n) => n * 2; // eslint-disable-line

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { const { total, rate } = this; return twice(total) + rate + half(total); } });
}

// eslint-disable-next-line
const half = (n) => n / 2;
`,
      others: { './rate': 'export const rate = 1;\n' },
      to: `${HEAD}import { rate } from './rate';
${BXL}
// Kept for later.
function total(n) { return n; }

// Doubles.
export const helper_twice = ${TWICE}

export const helper_half = jq\`def helper_half($n): js_div($n; 2);\`;

export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_twice, helper_half })(jq\`.total as $total | .rate as $rate | js_add(js_add(helper_twice($total); $rate); helper_half($total))\`) });
}
`,
      inputs: [{ total: 4, rate: 3 }],
    });
  });

  test('keeps a function with comments when its helper is there already', async function (assert) {
    let doc = '// Rounds as the tax office does.\n';
    let twice = 'const twice = (n) => n * 2;\n';
    let rest = `export const helper_twice = ${TWICE}
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
}
`;
    for (let [before, after] of [
      [doc + twice, doc + twice],
      [twice, ''],
    ]) {
      await convertsHelpers(assert, {
        card: HEAD + BXL + before + rest,
        to: (HEAD + BXL + after + rest).replace(
          'computeVia() { return twice(this.n); }',
          'computeVia: bxl.with({ helper_twice })(jq`helper_twice(.n)`)',
        ),
        inputs: [{ n: 4 }],
      });
    }
  });

  test('leaves a field that would make undefined differ from null', async function (assert) {
    let source = `${HEAD}export function add(a, b) { return a + b; }
export function bonus(n) { if (n > 10) { return 3; } }
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return add(this.n); } });
  @field b = contains(StringField, { computeVia() { return this.n + bonus(this.n); } });
}
`;
    let result = await convert(source);
    assert.strictEqual(result.source, source);
    assert.deepEqual(whyLeft(result.left, source), [
      ['Sample.a', 'rejected', 'missing-argument: add(this.n)'],
      ['Sample.b', 'rejected', 'missing-return: bonus(this.n)'],
    ]);
  });

  test('imports a helper by the URL of a module that a re-export names by path', async function (assert) {
    await convertsHelpers(assert, {
      card: `${HEAD}import { twice } from 'https://other.example/r/m';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
}
`,
      others: {
        'https://other.example/r/m': "export { twice } from '/lib/y';\n",
        'https://other.example/lib/y': `${BXL}export const twice = (n) => n * 2;
export const helper_twice = ${TWICE}
`,
      },
      to: `${HEAD}${BXL}import { helper_twice } from 'https://other.example/lib/y';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia: bxl.with({ helper_twice })(jq\`helper_twice(.n)\`) });
}
`,
      inputs: [{ n: 4 }],
    });
  });

  test("leaves the callers of a helper that doesn't read back", async function (assert) {
    let card = `${HEAD}import { twice } from './math';
export class Sample extends CardDef {
  @field a = contains(StringField, { computeVia() { return twice(this.n); } });
  @field b = contains(StringField, { computeVia() { return this.n; } });
}
`;
    let math = 'export const twice = (n) => n * 2;\n';
    let translator = await translatorOver({ './math': math });
    let translate = translator.translateComputeVia.bind(translator);
    translator.translateComputeVia = async (...args) => {
      let result = await translate(...args);
      if (result.status === 'translated') {
        for (let helper of Object.values(result.helpers)) {
          helper.source += '` + `';
        }
      }
      return result;
    };
    let results = await convertModules(
      [await moduleOf(card), await moduleOf(math, `${REALM}math`)],
      translator,
      realmOf,
      canWrite,
    );
    assert.strictEqual(results[1].source, math);
    assert.deepEqual(results[1].helpers, []);
    assert.deepEqual(whyLeft(results[0].left, card), [
      ['Sample.a', 'helpers-unwritten', `${REALM}math`],
    ]);
    assert.strictEqual(
      results[0].source,
      card
        .replace("'./math';\n", `'./math';\n${BXL}`)
        .replace('computeVia() { return this.n; }', 'computeVia: bxl(jq`.n`)'),
    );
  });
});
