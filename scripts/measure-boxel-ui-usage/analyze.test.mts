// node --test scripts/measure-boxel-ui-usage/analyze.test.mts
//
// These read the small boxel-ui in tests/fixture-boxel-ui, which stays the same
// as components are removed from the real package; only the first test reads
// the real one.
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { analyzeModule, type ModuleUsage } from './analyze.mts';
import { buildInventory, ENTRY_POINTS } from './inventory.mts';

const repo = join(import.meta.dirname, '..', '..');
const { transpileJS } = (await import(
  join(repo, 'packages', 'runtime-common', 'transpile.ts')
)) as { transpileJS: (src: string, filename: string) => Promise<string> };

const inventory = buildInventory(
  join(import.meta.dirname, 'tests', 'fixture-boxel-ui'),
);

// boxel-ui is being emptied, so its entry points may export nothing.
// Deleting boxel-ui means deleting this script too.
test('the real boxel-ui still yields an inventory', () => {
  let real = buildInventory(join(repo, 'packages', 'boxel-ui', 'src'));
  for (let entry of ENTRY_POINTS) {
    assert.ok(real.exports.has(entry), entry);
  }
});

test('an emptied boxel-ui yields an empty inventory', () => {
  let dir = mkdtempSync(join(tmpdir(), 'measure-empty-ui-'));
  try {
    for (let entry of ENTRY_POINTS) {
      writeFileSync(join(dir, `${entry}.gts`), 'export {};\n');
    }
    let empty = buildInventory(dir);
    assert.deepEqual(
      ENTRY_POINTS.map((entry) => empty.exports.get(entry)?.size),
      ENTRY_POINTS.map(() => 0),
    );
    assert.equal(empty.knobs.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const card = `
import { CardContainer as CC, Button, type BoxelButtonKind } from '@cardstack/boxel-ui/components';
import * as UI from '@cardstack/boxel-ui/components';
import { cssVar } from '@cardstack/boxel-ui/helpers';
import Pill from '@cardstack/boxel-ui/components/pill/index';
export { Tooltip } from '@cardstack/boxel-ui/components';
import Component from '@glimmer/component';

let kind: BoxelButtonKind = 'primary';

export default class Example extends Component {
  loadIcons() {
    return import('@cardstack/boxel-ui/icons');
  }
  <template>
    {{! --boxel-switch-width: 1px }}
    <CC @isThemed={{false}} style={{cssVar boxel-button-color="red"}}>
      <UI.Tooltip />
      <Button />
      <Pill />
    </CC>
    <UI.CardContainer @isThemed={{this.themed}} />
    <style scoped>
      .a {
        --boxel-pill-icon-size: 1rem;
        color: var(--boxel-tooltip-text-color);
      }
    </style>
  </template>
}
`;

function plain(usage: ModuleUsage) {
  let sorted = (map: Map<string, Set<string>>) =>
    Object.fromEntries([...map].sort().map(([k, v]) => [k, [...v].sort()]));
  return {
    paths: [...usage.paths].sort(),
    exports: sorted(usage.exports),
    knobs: sorted(usage.knobs),
    args: sorted(usage.args),
    parseFailed: usage.parseFailed,
  };
}

function plainValues(usage: ModuleUsage) {
  return Object.fromEntries(
    [...usage.knobValues].sort().map(([k, v]) => [k, [...v].sort()]),
  );
}

const runtimeExports = {
  'components#Button': ['value'],
  'components#CardContainer': ['namespace', 'value'],
  'components#Pill': ['value'],
  'components#Tooltip': ['namespace', 'reexport'],
  'helpers#cssVar': ['value'],
  'icons#*': ['all'],
};

const knobs = {
  '--boxel-button-color': ['set'],
  '--boxel-pill-icon-size': ['set'],
  '--boxel-tooltip-text-color': ['read'],
};

test('a card source', () => {
  assert.deepEqual(
    plain(analyzeModule(card, 'example.gts', inventory, 'source')),
    {
      paths: ['components', 'components/pill', 'helpers', 'icons'],
      exports: { ...runtimeExports, 'components#BoxelButtonKind': ['type'] },
      knobs,
      args: { 'components#CardContainer @isThemed': ['dynamic', 'false'] },
      parseFailed: false,
    },
  );
});

test('the same card as the realm server compiles it', async () => {
  let compiled = await transpileJS(card, '/example.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'example.gts', inventory, 'compiled')),
    {
      paths: ['components', 'components/pill', 'helpers', 'icons'],
      exports: runtimeExports,
      knobs,
      args: { 'components#CardContainer @isThemed': ['dynamic', 'false'] },
      parseFailed: false,
    },
  );
});

test('a stylesheet', () => {
  let css = `/* --boxel-pill-gap: 0 */
.x { --boxel-button-font: 600 1rem sans-serif; gap: var(--boxel-sp); }`;
  assert.deepEqual(
    plain(analyzeModule(css, 'x.css', inventory, 'source')).knobs,
    {
      '--boxel-button-font': ['set'],
    },
  );
});

test('shared tokens are not knobs unless named for a component', () => {
  assert.ok(inventory.sharedTokens.has('--boxel-sp'));
  assert.ok(!inventory.knobs.has('--boxel-sp'));
  assert.deepEqual(inventory.knobs.get('--boxel-button-min-width'), ['button']);
  for (let [name, folder] of [
    ['--boxel-button-secondary-background', 'button'],
    ['--boxel-button-xs', 'button'],
    ['--boxel-switch-thumb', 'switch'],
    ['--boxel-label-color', 'label'],
  ]) {
    assert.ok(inventory.sharedTokens.has(name), name);
    assert.deepEqual(inventory.knobs.get(name), [folder], name);
  }
  // Button doesn't read this size; the components that do own it.
  assert.deepEqual(inventory.knobs.get('--boxel-button-mini')?.sort(), [
    'icon-button',
    'pill',
  ]);
});

test('knob values and content hashes, for spotting copies', () => {
  let usage = analyzeModule(card, 'example.gts', inventory, 'source');
  assert.deepEqual(
    Object.fromEntries([...usage.knobValues].map(([k, v]) => [k, [...v]])),
    {
      '--boxel-button-color': ['?'],
      '--boxel-pill-icon-size': ['1rem'],
    },
  );
  let respaced = analyzeModule(
    card.replace(/\n/g, '\n  '),
    'copy.gts',
    inventory,
    'source',
  );
  assert.equal(respaced.contentHash, usage.contentHash);
});

test('knob uses: multi-line var(), style attributes, quoted names', () => {
  let source = `
import Component from '@glimmer/component';
export default class X extends Component {
  go(el: HTMLElement) {
    el.style.getPropertyValue('--boxel-pill-gap');
    el.style.removeProperty('--boxel-pill-icon-size');
  }
  <template>
    <div style="--boxel-button-color: red">x</div>
    <style scoped>
      .a {
        color: var(
          --boxel-tooltip-text-color
        );
      }
    </style>
  </template>
}
`;
  let usage = analyzeModule(source, 'x.gts', inventory, 'source');
  assert.deepEqual(plain(usage).knobs, {
    '--boxel-button-color': ['set'],
    '--boxel-pill-gap': ['read'],
    '--boxel-tooltip-text-color': ['read'],
  });
  assert.deepEqual([...usage.knobValues.get('--boxel-button-color')!], ['red']);
});

test('a namespace used whole reaches every export', async () => {
  let source = `
import * as UI from '@cardstack/boxel-ui/components';
export const all = UI;
export const b = UI.Button;
`;
  for (let [text, mode] of [
    [source, 'source'],
    [await transpileJS(source, '/ns.ts'), 'compiled'],
  ] as const) {
    assert.deepEqual(
      Object.keys(plain(analyzeModule(text, 'ns.ts', inventory, mode)).exports),
      ['components#*', 'components#Button'],
      mode,
    );
  }
});

test('a commented-out knob in a compiled template is not counted', async () => {
  let source = `
import Component from '@glimmer/component';
import { Pill } from '@cardstack/boxel-ui/components';
export default class X extends Component {
  <template>
    <Pill />
    <style scoped>
      .a { color: red; /* --boxel-pill-icon-size: 1rem; */ }
    </style>
  </template>
}
`;
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    {},
  );
});

test('namespace members used only as types, and plain text in templates', () => {
  let source = `
import * as UI from '@cardstack/boxel-ui/components';
import Component from '@glimmer/component';
let k: UI.BoxelButtonKind = 'primary';
export default class X extends Component {
  <template><UI.Button @isThemed /> <p>Edit UI here</p></template>
}
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).exports,
    {
      'components#BoxelButtonKind': ['type'],
      'components#Button': ['namespace'],
    },
  );
});

test('a /* inside a quoted string does not hide knobs', () => {
  let source = `
import Component from '@glimmer/component';
import { LoadingIndicator } from '@cardstack/boxel-ui/components';
export default class X extends Component {
  <template>
    <input type='file' accept='image/*' />
    <LoadingIndicator class='spin' />
    <style scoped>
      .spin { --boxel-loading-indicator-color: var(--accent); }
      /* layout */
    </style>
  </template>
}
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    { '--boxel-loading-indicator-color': ['set'] },
  );
});

test('a quoted name in a ternary is not a set', () => {
  let source = `
let name = flag ? '--boxel-button-color' : '--boxel-button-text-color';
let style = { '--boxel-pill-icon-size': '1rem' };
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).knobs,
    {
      '--boxel-pill-icon-size': ['set'],
    },
  );
});

test('a file and its compiled copy hash alike', async () => {
  let compiled = await transpileJS(card, '/example.gts');
  assert.equal(
    analyzeModule(card, 'example.gts', inventory, 'source').contentHash,
    analyzeModule(compiled, 'example.gts', inventory, 'compiled').contentHash,
  );
});

test('a style attribute records the same knob values compiled', async () => {
  let source = `
import { Button } from '@cardstack/boxel-ui/components';
<template>
  <Button style="--boxel-button-color: red; --boxel-button-text-color: blue" />
</template>
`;
  let compiled = await transpileJS(source, '/example.gts');
  let values = (text: string, mode: 'source' | 'compiled') =>
    plainValues(analyzeModule(text, 'example.gts', inventory, mode));
  assert.deepEqual(values(compiled, 'compiled'), values(source, 'source'));
  assert.deepEqual(values(source, 'source'), {
    '--boxel-button-color': ['red'],
    '--boxel-button-text-color': ['blue'],
  });

  let dynamic = `
import { Pill } from '@cardstack/boxel-ui/components';
<template>
  <Pill style="--boxel-pill-icon-size: {{@size}}" />
  <Pill style="--boxel-pill-icon-size: 2rem" />
</template>
`;
  assert.deepEqual(
    values(await transpileJS(dynamic, '/example.gts'), 'compiled'),
    values(dynamic, 'source'),
  );
});

test('comments and strings are read in source order', () => {
  let source = `
// a stylesheet glob: /* not a comment
let style = { '--boxel-pill-icon-size': '1rem' };
let css = \`
  .x { --boxel-button-color: red; }
\`; /* */
let url = 'https://example.com/a'; // --boxel-loading-indicator-color: red;
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).knobs,
    {
      '--boxel-button-color': ['set'],
      '--boxel-pill-icon-size': ['set'],
    },
  );
  let template = `
import Component from '@glimmer/component';
import { Pill } from '@cardstack/boxel-ui/components';
export default class X extends Component {
  <template>
    <p>Don't</p> <Pill /> <style scoped>.a { color: red; /* it's --boxel-pill-icon-size: 1rem; */ }</style>
  </template>
}
`;
  assert.deepEqual(
    plain(analyzeModule(template, 'x.gts', inventory, 'source')).knobs,
    {},
  );
});

test('a compiled module without template sources still counts its wire format', async () => {
  let source = `
import Component from '@glimmer/component';
import { CardContainer } from '@cardstack/boxel-ui/components';
import { cssVar } from '@cardstack/boxel-ui/helpers';
export default class X extends Component {
  <template><CardContainer @isThemed={{true}} style={{cssVar boxel-pill-icon-size='1rem'}} /></template>
}
`;
  let compiled = (await transpileJS(source, '/x.gts')).replace(
    /createTemplateFactory\(\s*\/\*[\s\S]*?\*\//g,
    'createTemplateFactory(',
  );
  let usage = plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled'));
  assert.deepEqual(usage.knobs, { '--boxel-pill-icon-size': ['set'] });
  assert.deepEqual(usage.args, {
    'components#CardContainer @isThemed': ['compiled'],
  });
});

test('a stray backtick in template text does not shield a comment', () => {
  let source = `
import Component from '@glimmer/component';
import { Pill } from '@cardstack/boxel-ui/components';
export default class X extends Component {
  <template>
    <p>Press the \` key</p>
    <Pill />
    <style scoped>
      /* .a { --boxel-pill-icon-size: 1rem; } */
    </style>
  </template>
  label = \`done\`;
}
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    {},
  );
});

test('a name that only matches the namespace is not a whole use', () => {
  let source = `
import * as UI from '@cardstack/boxel-ui/components';
let o = { UI: 1 };
o.UI;
function f(UI: number) { return UI; }
{ let UI = 2; UI; }
export const B = UI.Button;
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).exports,
    {
      'components#Button': ['namespace'],
    },
  );
  let whole = `
import * as UI from '@cardstack/boxel-ui/components';
let o = { UI };
`;
  assert.ok(
    'components#*' in
      plain(analyzeModule(whole, 'x.ts', inventory, 'source')).exports,
  );
});

test('a module exported under two names counts its deep imports under neither', () => {
  assert.deepEqual(inventory.sharedDeep.get('components/button#default'), [
    'components#BoxelButton',
    'components#Button',
  ]);
  let source = `
import B from '@cardstack/boxel-ui/components/button';
import { BoxelButton } from '@cardstack/boxel-ui/components';
import Pill from '@cardstack/boxel-ui/components/pill';
export const all = [B, BoxelButton, Pill];
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).exports,
    {
      'components/button#default': ['value'],
      'components#BoxelButton': ['value'],
      'components#Pill': ['value'],
    },
  );
});

test('a /* in template text does not hide later knobs', async () => {
  let source = `
import Component from '@glimmer/component';
import { Button } from '@cardstack/boxel-ui/components';
export default class X extends Component {
  <template>
    <p>Upload files matching src/* here</p>
    <Button class='a' />
    <style scoped>
      .a { --boxel-button-min-width: 10rem; } /* layout */
    </style>
  </template>
}
`;
  let expected = { '--boxel-button-min-width': ['set'] };
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    expected,
  );
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    expected,
  );
});

test('a stylesheet @import, quoted or not', () => {
  let paths = (css: string) =>
    plain(analyzeModule(css, 'x.css', inventory, 'source')).paths;
  let expected = paths(`@import '@cardstack/boxel-ui/styles/global.css';`);
  assert.equal(expected.length, 1);
  for (let css of [
    `@import "@cardstack/boxel-ui/styles/global.css";`,
    `@import url('@cardstack/boxel-ui/styles/global.css');`,
    `@import url( @cardstack/boxel-ui/styles/global.css ) screen;`,
  ]) {
    assert.deepEqual(paths(css), expected, css);
  }
});

test('a deep import of the module behind a re-export', () => {
  let source = `
import Item from '@cardstack/boxel-ui/components/accordion/item';
import { AccordionItem } from '@cardstack/boxel-ui/components/accordion';
export const all = [Item, AccordionItem];
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).exports,
    {
      'components#AccordionItem': ['value'],
    },
  );
});

test('type-only uses of a whole entry are not runtime uses', () => {
  for (let source of [
    `export type * from '@cardstack/boxel-ui/components';`,
    `import * as UI from '@cardstack/boxel-ui/components';\nexport type All = typeof UI;`,
    `import type * as UI from '@cardstack/boxel-ui/components';\nexport type K = UI.BoxelButtonKind;`,
  ]) {
    let exports = plain(
      analyzeModule(source, 'x.ts', inventory, 'source'),
    ).exports;
    for (let [key, kinds] of Object.entries(exports)) {
      assert.deepEqual(kinds, ['type'], `${key} in ${source}`);
    }
  }
});

test('an interpolated knob value is recorded as unknown', () => {
  let source = `
export function paint(el: HTMLElement, c: string) {
  el.style.cssText = \`--boxel-button-color: \${c}\`;
}
`;
  assert.deepEqual(
    plainValues(analyzeModule(source, 'x.ts', inventory, 'source')),
    { '--boxel-button-color': ['?'] },
  );
});

test('a // comment right after ) or ] is a comment', () => {
  let source = `
let a = [1]// --boxel-button-color: red;
foo()// --boxel-pill-icon-size: 1rem;
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).knobs,
    {},
  );
});

test('a /* inside a regex or a template literal hides no knobs', () => {
  let source = `
let trailing = /\\/*$/;
let note = \`see
  src/* for more\`;
export function paint(el: HTMLElement) {
  el.style.setProperty('--boxel-button-color', 'red');
}
/** a later comment */
`;
  for (let [label, text] of [
    ['regex', source.replace(/let note[\s\S]*?;\n/, '')],
    ['template literal', source.replace(/let trailing.*\n/, '')],
  ]) {
    assert.deepEqual(
      plain(analyzeModule(text!, 'x.ts', inventory, 'source')).knobs,
      { '--boxel-button-color': ['set'] },
      label,
    );
  }
});

test('knobs named in template prose or HTML comments are not used', async () => {
  let source = `
import Component from '@glimmer/component';
export default class X extends Component {
  <template>
    <!-- --boxel-pill-gap: 1px -->
    <p>Set --boxel-pill-icon-size: 3rem to resize, or use var(--boxel-button-color)</p>
    <div style="--boxel-switch-width: 2rem"></div>
  </template>
}
`;
  let expected = { '--boxel-switch-width': ['set'] };
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    expected,
  );
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    expected,
  );
});

test('a concatenated knob value is unknown, and a computed key is a set', () => {
  let source = `
import Component from '@glimmer/component';
import { htmlSafe } from '@ember/template';
export const style = { ['--boxel-pill-gap']: '1rem' };
export function paint(el: HTMLElement, c: string) {
  el.style.cssText = '--boxel-button-color: ' + c;
}
export default class X extends Component {
  <template>
    <div style={{htmlSafe (concat "--boxel-switch-width: " @w)}}></div>
  </template>
}
`;
  let usage = analyzeModule(source, 'x.gts', inventory, 'source');
  assert.deepEqual(plain(usage).knobs, {
    '--boxel-button-color': ['set'],
    '--boxel-pill-gap': ['set'],
    '--boxel-switch-width': ['set'],
  });
  assert.deepEqual(plainValues(usage), {
    '--boxel-button-color': ['?'],
    '--boxel-pill-gap': ['?'],
    '--boxel-switch-width': ['?'],
  });
});

test('a namespace name redeclared in a nested scope is not the import', () => {
  for (let body of [
    `function f({ UI }) { return UI.Pill; }`,
    `try {} catch (UI) { UI.Button; }`,
    `for (const UI of xs) { UI.Tooltip; }`,
    `function g() { function UI() {} return UI.Label; }`,
  ]) {
    let source = `import * as UI from '@cardstack/boxel-ui/components';\ndeclare const xs: any[];\n${body}\nexport const used = UI.Switch;`;
    assert.deepEqual(
      plain(analyzeModule(source, 'x.ts', inventory, 'source')).exports,
      { 'components#Switch': ['namespace'] },
      body,
    );
  }
});

test('a property named scope in a source module is still a use', () => {
  let source = `import * as UI from '@cardstack/boxel-ui/components';
export const o = { scope: UI };
export const b = UI.Button;
`;
  let exports = plain(
    analyzeModule(source, 'x.ts', inventory, 'source'),
  ).exports;
  assert.deepEqual(exports['components#*'], ['all']);
});

test('a regex right after a statement header or a block hides no knobs', () => {
  for (let source of [
    `function f(s: string) { if (s) /a\\/*/.test(s); return s; }\nlet css = '--boxel-pill-gap: 1px';\n/** later */`,
    `function g() {}\n/a\\/*/.test('x');\nlet css = '--boxel-pill-gap: 1px';\n/** later */`,
  ]) {
    assert.deepEqual(
      plain(analyzeModule(source, 'x.ts', inventory, 'source')).knobs,
      { '--boxel-pill-gap': ['set'] },
      source,
    );
  }
});

test('a non-null assertion before / divides, and a bracket assignment sets', () => {
  let source = `
export function paint(el: HTMLElement, o: Record<string, string>) {
  let half = el.offsetWidth! / 2; // --boxel-button-color: red;
  o['--boxel-pill-gap'] = \`\${half}px\`;
}
/** later */
`;
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).knobs,
    {
      '--boxel-pill-gap': ['set'],
    },
  );
});

test('a compiled module without templates has no hash keys', () => {
  let compiled = `export const name = "boxel-pill-gap";`;
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.ts', inventory, 'compiled')).knobs,
    {},
  );
});

test('a type imported without the type keyword is still a type', async () => {
  let source = `
import { BoxelButtonKind, Pill } from '@cardstack/boxel-ui/components';
import * as UI from '@cardstack/boxel-ui/components';
export { BoxelButtonKind as Kind } from '@cardstack/boxel-ui/components';
export let k: BoxelButtonKind = 'primary';
export let j: UI.BoxelButtonKind = 'primary';
export const p = Pill;
`;
  let expected = {
    'components#BoxelButtonKind': ['type'],
    'components#Pill': ['value'],
  };
  assert.deepEqual(
    plain(analyzeModule(source, 'x.ts', inventory, 'source')).exports,
    expected,
  );
  let compiled = await transpileJS(source, '/x.ts');
  let exports = plain(
    analyzeModule(compiled, 'x.ts', inventory, 'compiled'),
  ).exports;
  assert.deepEqual(exports['components#BoxelButtonKind'] ?? ['type'], ['type']);
  assert.deepEqual(exports['components#Pill'], ['value']);
});

test("a moved component's knobs still count with the snapshot", () => {
  let dir = mkdtempSync(join(tmpdir(), 'measure-moved-'));
  try {
    cpSync(join(import.meta.dirname, 'tests', 'fixture-boxel-ui'), dir, {
      recursive: true,
    });
    // Pill now lives in Pret UI, and boxel-ui only re-exports it; a tooltip
    // still styles the pills it renders
    writeFileSync(
      join(dir, 'components', 'pill', 'index.gts'),
      `export { default } from '@cardstack/pretui/components/pill';\n`,
    );
    writeFileSync(
      join(dir, 'components', 'tooltip', 'pill.gts'),
      `<template><style scoped>.t { --boxel-pill-icon-size: 1rem; }</style></template>\n`,
    );
    let css = `.a { --boxel-pill-gap: 1px; }`;
    let knobs = (inv: ReturnType<typeof buildInventory>) =>
      plain(analyzeModule(css, 'x.css', inv, 'source')).knobs;
    assert.deepEqual(knobs(buildInventory(dir)), {});
    assert.deepEqual(buildInventory(dir).knobs.get('--boxel-pill-icon-size'), [
      'tooltip',
    ]);
    let moved = buildInventory(dir, { knobSnapshot: inventory.knobs });
    assert.deepEqual(moved.knobs.get('--boxel-pill-gap'), ['pill']);
    assert.deepEqual(moved.knobs.get('--boxel-pill-icon-size'), ['pill']);
    assert.deepEqual(knobs(moved), { '--boxel-pill-gap': ['set'] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hash keys count only on cssVar and setCssVar', async () => {
  let source = `
import { cssVar } from '@cardstack/boxel-ui/helpers';
import { setCssVar } from '@cardstack/boxel-ui/modifiers';
import { hash } from '@ember/helper';
<template>
  <div {{setCssVar --boxel-pill-gap='1px' boxel-switch-width='2px'}}></div>
  <div style={{cssVar boxel-button-color='red'}}></div>
  {{yield (hash boxel-tooltip-text-color='blue')}}
</template>
`;
  let expected = {
    '--boxel-button-color': ['set'],
    '--boxel-pill-gap': ['set'],
    '--boxel-switch-width': ['set'],
  };
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    expected,
  );
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    expected,
  );
});

test('an import type counts as a type use', () => {
  let usage = plain(
    analyzeModule(
      `export type Kind = import('@cardstack/boxel-ui/components').BoxelButtonKind;
export type All = typeof import('@cardstack/boxel-ui/helpers');`,
      'x.ts',
      inventory,
      'source',
    ),
  );
  assert.deepEqual(usage.paths, ['components', 'helpers']);
  assert.deepEqual(usage.exports, {
    'components#BoxelButtonKind': ['type'],
    'helpers#*': ['type'],
  });
});

test('a value import referenced only in type positions is a type use', () => {
  let exports = (source: string, filename = 'x.ts') =>
    plain(analyzeModule(source, filename, inventory, 'source')).exports;
  let imports = `import { Pill, Button, Tooltip, Switch } from '@cardstack/boxel-ui/components';\n`;
  assert.deepEqual(
    exports(
      `${imports}
export type P = InstanceType<typeof Pill>;
export class B extends Button {}
export const s = typeof Switch;
<template><Tooltip /></template>`,
      'x.gts',
    ),
    {
      'components#Button': ['value'],
      'components#Pill': ['type'],
      'components#Switch': ['value'],
      'components#Tooltip': ['value'],
    },
  );
  // an unused import still counts, since nothing shows it's erased
  assert.deepEqual(exports(`${imports}`)['components#Pill'], ['value']);
});

test('an @import in a template style block counts its path', async () => {
  let source = `<template>
  <style scoped>
    @import url('@cardstack/boxel-ui/styles/global.css');
    .a { color: red; }
  </style>
</template>`;
  let expected = ['styles/global.css'];
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).paths,
    expected,
  );
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).paths,
    expected,
  );
});

test('renamed and deep-path cssVar and setCssVar still set knobs', async () => {
  let source = `
import { cssVar as cv } from '@cardstack/boxel-ui/helpers';
import { cssVar as fn } from '@cardstack/boxel-ui/helpers/css-var';
import { setCssVar as scv } from '@cardstack/boxel-ui/modifiers';
<template>
  <div style={{cv boxel-button-color='red'}}></div>
  <div style={{fn boxel-pill-icon-size='1rem'}}></div>
  <div {{scv boxel-pill-gap='1px'}}></div>
</template>
`;
  let expected = {
    '--boxel-button-color': ['set'],
    '--boxel-pill-gap': ['set'],
    '--boxel-pill-icon-size': ['set'],
  };
  assert.deepEqual(
    plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
    expected,
  );
  let compiled = await transpileJS(source, '/x.gts');
  assert.deepEqual(
    plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    expected,
  );
});

test('a type use beside a value use the compiler keeps is a value use', async () => {
  for (let body of [
    // a template use
    `export type P = InstanceType<typeof Pill>;\n<template><Pill /></template>`,
    // a computed key inside a type is an expression
    `export interface I { [Pill.name]: string }`,
    // a decorator outside a method whose parameter shadows the import
    `export type P = typeof Pill;\nexport class X { @Pill.dec m(Pill: string) {} }`,
  ]) {
    let source = `import { Pill } from '@cardstack/boxel-ui/components';\n${body}`;
    assert.deepEqual(
      plain(analyzeModule(source, 'x.gts', inventory, 'source')).exports[
        'components#Pill'
      ],
      ['value'],
      body,
    );
    let compiled = await transpileJS(source, '/x.gts');
    assert.match(compiled, /boxel-ui\/components/, body);
  }
});

test('a cssVar renamed from another module is not a setter, a copy is', async () => {
  let knobs = async (imports: string) => {
    let source = `${imports}
<template><div style={{cssVar boxel-pill-gap='1px'}}></div></template>
`;
    let compiled = await transpileJS(source, '/x.gts');
    return [
      plain(analyzeModule(source, 'x.gts', inventory, 'source')).knobs,
      plain(analyzeModule(compiled, 'x.gts', inventory, 'compiled')).knobs,
    ];
  };
  let set = { '--boxel-pill-gap': ['set'] };
  for (let imports of [
    `import { hash as cssVar } from '@ember/helper';`,
    `import { concat as cssVar } from '@ember/helper';`,
  ]) {
    assert.deepEqual(await knobs(imports), [{}, {}], imports);
  }
  // a realm's own copy of the helper still sets the knob
  for (let imports of [
    `import { cssVar } from './utils/css-var';`,
    `import cssVar from './helpers/css-var';`,
    `import { cssVar as cssVar } from './utils/css-var';`,
    `import { default as cssVar } from './helpers/css-var';`,
    `import { boxelCssVar as cssVar } from './helpers/css-var';`,
    `import { boxelCssVar as cssVar } from '/helpers/css-var';`,
    `import { boxelCssVar as cssVar } from 'https://realm.example/r/helpers/css-var';`,
    `import { boxelCssVar as cssVar } from '@cardstack/catalog/helpers/css-var';`,
    // a package's export under its own name
    `import { cssVar } from 'some-package';`,
    `import { cssVar as cssVar } from 'some-package';`,
  ]) {
    assert.deepEqual(await knobs(imports), [set, set], imports);
  }
});

test('a value import only re-exported as a type is a type use', async () => {
  let kind = (body: string) =>
    plain(
      analyzeModule(
        `import { Pill } from '@cardstack/boxel-ui/components';\n${body}`,
        'x.ts',
        inventory,
        'source',
      ),
    ).exports['components#Pill'];
  for (let body of [`export type { Pill };`, `export { type Pill as P };`]) {
    assert.deepEqual(kind(body), ['type'], body);
    let compiled = await transpileJS(
      `import { Pill } from '@cardstack/boxel-ui/components';\n${body}`,
      '/x.ts',
    );
    assert.doesNotMatch(compiled, /boxel-ui\/components/, body);
  }
  // a plain re-export keeps it a value
  assert.deepEqual(kind(`export { Pill };`), ['value']);
  assert.deepEqual(kind(`export { Pill as P };`), ['value']);
});

test("a .gts content-tag can't split still shows its boxel-ui imports, value imports as runtime ones, and its knobs", () => {
  let source = `import Component from '@glimmer/component'; import { Pill } from '@cardstack/boxel-ui/components';
import {
  Button, // don't remove
  type BoxelButtonKind,
} from "@cardstack/boxel-ui/components"
import { cssVar } from '@cardstack/boxel-ui/helpers';
export const x = <template><Pill /><style scoped>.a { --boxel-pill-gap: 1px }</style></template`;
  let usage = analyzeModule(source, 'broken.gts', inventory, 'source');
  assert.equal(usage.parseFailed, true);
  assert.equal(usage.importsOnly, true);
  assert.deepEqual(
    Object.fromEntries([...usage.exports].map(([k, v]) => [k, [...v]])),
    {
      'components#Pill': ['value'],
      'components#Button': ['value'],
      'components#BoxelButtonKind': ['type'],
      'helpers#cssVar': ['value'],
    },
  );
  assert.deepEqual(
    Object.fromEntries([...usage.knobs].map(([k, v]) => [k, [...v]])),
    { '--boxel-pill-gap': ['set'] },
  );
});

test("a .gts content-tag can't split shows its imports outside strings, `import('…')`s and the knobs it sets", () => {
  let read = (js: string, template = '') => {
    let usage = analyzeModule(
      `${js}\nexport const x = <template>${template}</template`,
      'broken.gts',
      inventory,
      'source',
    );
    assert.equal(usage.importsOnly, true);
    return {
      exports: Object.fromEntries(
        [...usage.exports].map(([k, v]) => [k, [...v]]),
      ),
      knobs: Object.fromEntries([...usage.knobs].map(([k, v]) => [k, [...v]])),
    };
  };
  let ui = '@cardstack/boxel-ui/components';

  // a code example in a template literal isn't an import; one in its
  // substitution or after it is
  assert.deepEqual(
    read(
      `let doc = \`\nimport { Pill } from '${ui}';\n\${import('${ui}/tooltip')}\n\`;\nimport { Button } from '${ui}';`,
    ).exports,
    { 'components#Button': ['value'], 'components/tooltip#*': ['all'] },
  );

  let button = `import { Button } from '${ui}';\nlet a = \`x\`;`;
  for (let js of [
    // pasted with its Markdown fence, or half of it
    `\`\`\`gts\n${button}\n\`\`\``,
    `\`\`\`gts\n${button}`,
    // an unpaired backtick
    `Fix the card\`s import\n${button}`,
    `import {\n<<<<<<< HEAD\n  Button,\n=======\n>>>>>>> other\n} from '${ui}';`,
  ]) {
    assert.deepEqual(read(js).exports, { 'components#Button': ['value'] }, js);
  }

  let importCalls: [string, Record<string, string[]>][] = [
    [`import('${ui}')`, { 'components#*': ['all'] }],
    [`import(\n'${ui}',\n)`, { 'components#*': ['all'] }],
    [`import('${ui}').then((m) => m.Pill)`, { 'components#*': ['all'] }],
    [
      `0 as import('${ui}').BoxelButtonKind`,
      {
        'components#BoxelButtonKind': ['type'],
      },
    ],
    [`0 as typeof import('${ui}')`, { 'components#*': ['type'] }],
  ];
  for (let [expression, exports] of importCalls) {
    assert.deepEqual(
      read(
        `export class A { load = () => ${expression}; }\nimport { Button } from '${ui}';`,
      ).exports,
      { ...exports, 'components#Button': ['value'] },
      expression,
    );
  }

  let set = { '--boxel-pill-gap': ['set'] };
  for (let hash of [
    `style={{cssVar boxel-pill-gap='1px'}}`,
    `{{setCssVar --boxel-pill-gap='1px'}}`,
  ]) {
    assert.deepEqual(read('', `<div ${hash} />`).knobs, set, hash);
  }
  assert.deepEqual(
    read(`let v = {\n  // the gap\n  '--boxel-pill-gap': '1px',\n};`).knobs,
    set,
  );
  assert.deepEqual(
    read(
      '',
      '<style scoped>.a { background: url(https://a.test/x.png); --boxel-pill-gap: 1px }</style>',
    ).knobs,
    set,
  );
  assert.deepEqual(
    read('', `{{! boxel-pill-gap='1px' }}<!-- --boxel-pill-gap: 1px -->`).knobs,
    {},
  );
});
