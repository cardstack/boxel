import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { basename } from 'path';
import {
  analyzeBxlFormula,
  BXL_FORMULA_VIOLATION_CODES,
  type BxlFormulaSource,
} from '@cardstack/bxl';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import {
  resolverReasons,
  type ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import { parseModuleIR } from '@cardstack/runtime-common/module-ir/parse';
import {
  unreadReasons,
  type FormulaIR,
  type ModuleIR,
} from '@cardstack/runtime-common/module-ir/types';

// The authoring reference has one entry for each reason code (ADR 066 §1.12).
// This holds it to the parser, the resolver and the BXL analysis: every code
// has an entry, every entry has a code, and every example does what the doc
// says it does.

const doc = readFileSync(
  new URL('../../../docs/card-definition-syntax.md', import.meta.url),
  'utf8',
);

const ALL_CODES: string[] = [
  ...unreadReasons,
  ...resolverReasons,
  ...BXL_FORMULA_VIOLATION_CODES,
  // ADR 066 §1.9 gives the resolver this one, which it doesn't report yet.
  'helper-name-mismatch',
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

const REALM = 'https://realm.example/';
const BASE_REALM = '@cardstack/base/';

// The codes an example gives, from the parser, the resolver, and the analysis
// of its helpers and of each formula with the helpers it names. `resolver` holds
// the resolver's alone.
async function codesIn({ line, modules }: Example) {
  if (modules.size === 0) {
    throw new Error(`line ${line}: an example with no code block`);
  }
  let irs = new Map<string, ModuleIR>();
  for (let [name, source] of modules) {
    let ir = await parseModuleIR(`${REALM}${name}.gts`, source);
    if (ir.parseError) {
      throw new Error(`${name} doesn't parse: ${ir.parseError.message}`);
    }
    irs.set(name, ir);
  }
  let codes = new Set<string>();
  let resolver = new Set<string>();
  for (let ir of irs.values()) {
    ir.unread.forEach(({ reason }) => codes.add(reason));
    if (ir.helpers.some(({ exported, defName }) => exported !== defName)) {
      codes.add('helper-name-mismatch');
    }
    for (let code of await resolverCodes(ir, irs)) {
      codes.add(code);
      resolver.add(code);
    }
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
            formulaSource(options.computeVia, ir, irs),
          ).violations.forEach(({ code }) => codes.add(code));
        }
      }
    }
  }
  return { codes: [...codes].sort(), resolver };
}

function formulaSource(
  formula: FormulaIR,
  ir: ModuleIR,
  irs: Map<string, ModuleIR>,
): BxlFormulaSource {
  let helpers: BxlFormulaSource['with'] = {};
  for (let [key, ref] of Object.entries(formula.with)) {
    let source =
      ref.kind === 'local' ? ir : irs.get(ref.specifier.replace('./', ''));
    let exported =
      ref.kind === 'local'
        ? ref.name
        : ref.kind === 'import'
          ? ref.imported
          : ref.member;
    let helper = source?.helpers.find((h) => h.exported === exported);
    if (!helper) {
      throw new Error(`no helper ${exported} for ${key}`);
    }
    helpers[key] = { mode: helper.mode, source: helper.source };
  }
  return { mode: formula.mode, source: formula.source, with: helpers };
}

async function resolverCodes(
  ir: ModuleIR,
  irs: Map<string, ModuleIR>,
): Promise<string[]> {
  let resolved = await resolveModuleDefinitions(ir, {
    async lookupModuleIR(identifier) {
      if (identifier.startsWith(REALM)) {
        let name = identifier.slice(REALM.length);
        return irs.get(name) ?? (await unshownModule(name, irs));
      }
      return identifier.startsWith(BASE_REALM)
        ? await baseModule(identifier.slice(BASE_REALM.length))
        : 'non-realm';
    },
    lowerOperations:
      lowerOperationDeclarations as ResolverContext['lowerOperations'],
  });
  if ('error' in resolved) {
    throw new Error(resolved.error.message);
  }
  return Object.values(resolved.definitions).flatMap((entry) => {
    if ('error' in entry) {
      throw new Error(entry.error.message);
    }
    let { translation } = entry.definition;
    return translation.status === 'rejected'
      ? translation.reasons.map(({ code }) => code)
      : [];
  });
}

// A module an example imports but doesn't show. Each name imported from it
// stands for a field definition.
async function unshownModule(
  name: string,
  irs: Map<string, ModuleIR>,
): Promise<ModuleIR> {
  let names = new Set(
    [...irs.values()].flatMap(({ imports }) =>
      imports
        .filter(({ specifier }) => specifier === `./${name}`)
        .map(({ imported }) => imported),
    ),
  );
  return await parseModuleIR(
    `${REALM}${name}.gts`,
    [
      `import { FieldDef } from '${BASE_REALM}card-api';`,
      ...[...names].map((n) => `export class ${n} extends FieldDef {}`),
    ].join('\n'),
  );
}

async function baseModule(name: string): Promise<ModuleIR | 'missing'> {
  for (let extension of ['.gts', '.ts']) {
    let url = new URL(`../../base/${name}${extension}`, import.meta.url);
    if (existsSync(url)) {
      return await parseModuleIR(
        `${BASE_REALM}${name}${extension}`,
        readFileSync(url, 'utf8'),
      );
    }
  }
  return 'missing';
}

module(basename(import.meta.filename), function () {
  test('there is exactly one entry for each reason code', function (assert) {
    assert.deepEqual(entries.map(({ code }) => code).sort(), ALL_CODES.sort());
  });

  test('every code block outside an entry shows allowed syntax', async function (assert) {
    assert.true(others.length > 0);
    for (let example of others) {
      assert.deepEqual(
        (await codesIn(example)).codes,
        [],
        `line ${example.line}`,
      );
    }
  });

  // Lint reports the parser's codes. An entry for any other code belongs to a
  // code only the resolver or the BXL analysis gives.
  test('lint has a message for each parser code, which links to its entry', function (assert) {
    let { rules } = createRequire(import.meta.url)(
      '@cardstack/eslint-plugin-boxel',
    );
    let messages: Record<string, string> =
      rules['definition-syntax'].meta.messages;
    let notLinted = ALL_CODES.filter(
      (code) => !(unreadReasons as readonly string[]).includes(code),
    );
    assert.deepEqual(
      Object.keys(messages).sort(),
      entries
        .map(({ code }) => code)
        .filter((code) => !notLinted.includes(code))
        .sort(),
    );
    for (let [code, message] of Object.entries(messages)) {
      assert.true(
        message.includes(
          `(${code}: https://github.com/cardstack/boxel/blob/main/docs/card-definition-syntax.md#${code})`,
        ),
        message,
      );
    }
  });

  for (let { code, allowed, rejected, fix } of entries) {
    test(`the ${code} entry's examples do what it says`, async function (assert) {
      assert.true(allowed.length > 0, 'has an allowed example');
      assert.true(rejected.length > 0, 'has a rejected example');
      assert.notStrictEqual(fix, '', 'has a fix');
      for (let example of allowed) {
        assert.deepEqual(
          (await codesIn(example)).codes,
          [],
          `line ${example.line}`,
        );
      }
      for (let example of rejected) {
        let { codes, resolver } = await codesIn(example);
        assert.deepEqual(codes, [code], `line ${example.line}`);
        // Node indexes what the resolver accepts, so it has to reject what the
        // parser marks.
        if ((unreadReasons as readonly string[]).includes(code)) {
          assert.true(resolver.has(code), `line ${example.line}: resolver`);
        }
      }
    });
  }
});
