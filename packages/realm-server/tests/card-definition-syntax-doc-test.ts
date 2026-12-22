import QUnit from 'qunit';
const { module, test } = QUnit;
import { readFileSync } from 'fs';
import { basename } from 'path';
import {
  analyzeBxlFormula,
  BXL_FORMULA_VIOLATION_CODES,
  type BxlFormulaSource,
} from '@cardstack/bxl';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import {
  unreadReasons,
  type FormulaIR,
  type ModuleIR,
  type Ref,
} from '@cardstack/runtime-common/module-ir/types';
import { assertIsSerializerName } from '@cardstack/runtime-common/serializers/index';

// The authoring reference has one entry for each reason code (ADR 066 §1.12).
// This holds it to the parser and the BXL analysis: every code has an entry,
// every entry has a code, and every example does what the doc says it does.

const doc = readFileSync(
  new URL('../../../docs/card-definition-syntax.md', import.meta.url),
  'utf8',
);

// Codes ADR 066 §1.9 gives the resolver that neither list above has.
const RESOLVER_CODES = [
  'helper-name-mismatch',
  'non-realm-definition',
  'unknown-serializer',
];

const ALL_CODES: string[] = [
  ...unreadReasons,
  ...BXL_FORMULA_VIOLATION_CODES,
  ...RESOLVER_CODES,
];

interface Example {
  line: number;
  // One source for each code block, by module name.
  modules: Map<string, string>;
}

interface Entry {
  code: string;
  allowed: Example[];
  rejected: Example[];
  fix: string;
}

// The doc's first code block holds the imports every example starts with. An
// entry is a heading that is one code; `**Allowed**` and `**Rejected**` each
// start an example made of the code blocks that follow. A code block anywhere
// else shows allowed syntax too.
function readDoc(markdown: string) {
  let entries: Entry[] = [];
  let others: Example[] = [];
  let imports: string | undefined;
  let entry: Entry | undefined;
  let example: Example | undefined;
  let block: { line: number; text: string[] } | undefined;
  for (let [i, line] of markdown.split('\n').entries()) {
    if (block) {
      if (line !== '```') {
        block.text.push(line);
        continue;
      }
      let source = block.text.join('\n');
      if (imports === undefined) {
        imports = source;
      } else {
        if (!example) {
          example = { line: block.line, modules: new Map() };
          others.push(example);
        }
        let name = /^\/\/ (\S+)\.gts$/.exec(block.text[0])?.[1] ?? 'example';
        if (example.modules.has(name)) {
          throw new Error(`line ${block.line}: a second ${name} module`);
        }
        example.modules.set(name, `${imports}\n${source}\n`);
      }
      block = undefined;
    } else if (line.startsWith('```')) {
      if (!/^```g?ts$/.test(line)) {
        throw new Error(`line ${i + 1}: a code block must be ts or gts`);
      }
      block = { line: i + 1, text: [] };
    } else if (line.startsWith('#')) {
      let code = /^### `(.+)`$/.exec(line)?.[1];
      entry = code ? { code, allowed: [], rejected: [], fix: '' } : undefined;
      if (entry) {
        entries.push(entry);
      }
      example = undefined;
    } else if (line === '**Allowed**' || line === '**Rejected**') {
      example = { line: i + 1, modules: new Map() };
      entry![line === '**Allowed**' ? 'allowed' : 'rejected'].push(example);
    } else if (line.startsWith('**Fix:**')) {
      entry!.fix = line.slice('**Fix:**'.length).trim();
      example = undefined;
    } else if (line !== '') {
      example = undefined;
    }
  }
  return { entries, others };
}

const { entries, others } = readDoc(doc);

// The codes an example gives, from the parser, the analysis of its helpers and
// of each formula with the helpers it names, and what the resolver checks on
// the parsed form.
async function codesIn({ line, modules }: Example): Promise<string[]> {
  if (modules.size === 0) {
    throw new Error(`line ${line}: an example with no code block`);
  }
  let irs = new Map<string, ModuleIR>();
  for (let [name, source] of modules) {
    let ir = await parseModuleIR(`https://realm.example/${name}.gts`, source);
    if (ir.parseError) {
      throw new Error(`${name} doesn't parse: ${ir.parseError.message}`);
    }
    irs.set(name, ir);
  }
  let codes = new Set<string>();
  for (let ir of irs.values()) {
    ir.unread.forEach(({ reason }) => codes.add(reason));
    resolverCodes(ir).forEach((code) => codes.add(code));
    // A module's helpers may call each other, so they are checked together.
    analyzeBxlFormula({
      mode: 'jq',
      source: '.',
      with: Object.fromEntries(
        ir.helpers.map(({ defName, mode, source }) => [
          defName,
          { mode, source },
        ]),
      ),
    }).violations.forEach(({ code }) => codes.add(code));
    for (let { fields } of ir.classes) {
      for (let { options } of fields) {
        if (options.computeVia && 'source' in options.computeVia) {
          analyzeBxlFormula(
            formulaSource(options.computeVia, irs),
          ).violations.forEach(({ code }) => codes.add(code));
        }
      }
    }
  }
  return [...codes].sort();
}

function formulaSource(
  formula: FormulaIR,
  irs: Map<string, ModuleIR>,
): BxlFormulaSource {
  let helpers: BxlFormulaSource['with'] = {};
  for (let [key, ref] of Object.entries(formula.with)) {
    if (ref.kind === 'local') {
      throw new Error(`${key} isn't imported`);
    }
    let exported = ref.kind === 'import' ? ref.imported : ref.member;
    let helper = irs
      .get(ref.specifier.replace('./', ''))
      ?.helpers.find((h) => h.exported === exported);
    if (!helper) {
      throw new Error(`${ref.specifier} has no helper ${exported}`);
    }
    helpers[key] = { mode: helper.mode, source: helper.source };
  }
  return { mode: formula.mode, source: formula.source, with: helpers };
}

function resolverCodes(ir: ModuleIR): string[] {
  let codes: string[] = [];
  if (ir.helpers.some(({ exported, defName }) => exported !== defName)) {
    codes.push('helper-name-mismatch');
  }
  for (let { extends: parent, fields, serializerName } of ir.classes) {
    if ([parent, ...fields.map(({ type }) => type)].some(isOutsideRealms)) {
      codes.push('non-realm-definition');
    }
    if (typeof serializerName === 'string') {
      try {
        assertIsSerializerName(serializerName);
      } catch {
        codes.push('unknown-serializer');
      }
    }
  }
  return codes;
}

function isOutsideRealms(ref: Ref | { kind: 'unread' }): boolean {
  return (
    (ref.kind === 'import' || ref.kind === 'namespace') &&
    !ref.specifier.startsWith('./') &&
    !ref.specifier.startsWith('@cardstack/base/')
  );
}

module(basename(import.meta.filename), function () {
  test('there is exactly one entry for each reason code', function (assert) {
    assert.deepEqual(entries.map(({ code }) => code).sort(), ALL_CODES.sort());
  });

  test('every code block outside an entry shows allowed syntax', async function (assert) {
    assert.true(others.length > 0);
    for (let example of others) {
      assert.deepEqual(await codesIn(example), [], `line ${example.line}`);
    }
  });

  for (let { code, allowed, rejected, fix } of entries) {
    test(`the ${code} entry's examples do what it says`, async function (assert) {
      assert.true(allowed.length > 0, 'has an allowed example');
      assert.true(rejected.length > 0, 'has a rejected example');
      assert.notStrictEqual(fix, '', 'has a fix');
      for (let example of allowed) {
        assert.deepEqual(await codesIn(example), [], `line ${example.line}`);
      }
      for (let example of rejected) {
        assert.deepEqual(
          await codesIn(example),
          [code],
          `line ${example.line}`,
        );
      }
    });
  }
});
