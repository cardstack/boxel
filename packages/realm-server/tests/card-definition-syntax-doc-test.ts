import QUnit from 'qunit';
const { module, test } = QUnit;
import { existsSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { basename, join } from 'path';
import { ensureBoxelSkills } from '../../boxel-cli/scripts/boxel-skills.mts';
import { BXL_FORMULA_VIOLATION_CODES } from '@cardstack/bxl';
import { lowerOperationDeclarations } from '@cardstack/runtime-common/card-operations';
import { definitionProblems } from '@cardstack/runtime-common/definition-resolver/definition-markers';
import { resolveModuleDefinitions } from '@cardstack/runtime-common/definition-resolver/resolve';
import {
  resolverReasons,
  type ResolverContext,
} from '@cardstack/runtime-common/definition-resolver/types';
import { unreadReasons } from '@cardstack/runtime-common/module-ir/types';
import type { ModuleSource } from '@cardstack/runtime-common/translator/helpers';
import { TRANSLATOR_REASONS } from '@cardstack/runtime-common/translator/reasons';
import { lookupPlatformIconModuleIR } from '../lib/platform-icon-modules.ts';
import { readModule } from './helpers/definition-resolver.ts';

// The authoring reference has one entry for each reason code (ADR 066 §1.12).
// This holds it to the parser and the resolver, which runs the BXL analysis:
// every code has an entry, every entry has a code, and every example does what
// the doc says it does.

const doc = readFileSync(
  new URL('../../../docs/card-definition-syntax.md', import.meta.url),
  'utf8',
);

const ALL_CODES: string[] = [
  ...unreadReasons,
  ...resolverReasons,
  ...BXL_FORMULA_VIOLATION_CODES,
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

// The `card-definition-syntax` skill in cardstack/boxel-skills carries a copy of
// the doc's entries, so the release this repo pins is held to the same rules.
// Releases up to v0.1.32 don't have the skill.
const skillReferences = join(
  ensureBoxelSkills(),
  'card-definition-syntax',
  'references',
);
const skillDocs = existsSync(skillReferences)
  ? ['definitions.md', 'formulas.md'].map((name) =>
      readDoc(readFileSync(join(skillReferences, name), 'utf8')),
    )
  : undefined;

const REALM = 'https://realm.example/';
const BASE_REALM = '@cardstack/base/';

// The codes an example gives, from the parser and the resolver. `resolver`
// holds the resolver's alone, and `lint` those lint finds in one module at a
// time besides the parser's.
async function codesIn({ line, modules }: Example) {
  if (modules.size === 0) {
    throw new Error(`line ${line}: an example with no code block`);
  }
  let read = new Map<string, ModuleSource>();
  for (let [name, source] of modules) {
    let module = await readModule(`${REALM}${name}.gts`, source);
    if (module.ir.parseError) {
      throw new Error(`${name} doesn't parse: ${module.ir.parseError.message}`);
    }
    read.set(name, module);
  }
  let codes = new Set<string>();
  let resolver = new Set<string>();
  let lint = new Set<string>();
  for (let module of read.values()) {
    module.ir.unread.forEach(({ reason }) => codes.add(reason));
    definitionProblems(module.ir).forEach(({ code }) => lint.add(code));
    for (let code of await resolverCodes(module, read)) {
      codes.add(code);
      resolver.add(code);
    }
  }
  return { codes: [...codes].sort(), resolver, lint };
}

// A `computeVia` in JavaScript has no code of its own from the resolver, which
// translates it, or rejects it with the translator's codes. Either way the
// resolver saw JavaScript where the syntax takes a formula, so it counts as
// `js-compute`.
async function resolverCodes(
  module: ModuleSource,
  read: Map<string, ModuleSource>,
): Promise<string[]> {
  let resolved = await resolveModuleDefinitions(module, {
    async lookupModule(identifier) {
      if (identifier.startsWith(REALM)) {
        let name = identifier.slice(REALM.length);
        return read.get(name) ?? (await unshownModule(name, read));
      }
      return identifier.startsWith(BASE_REALM)
        ? await baseModule(identifier.slice(BASE_REALM.length))
        : 'non-realm';
    },
    lookupIconModuleIR: lookupPlatformIconModuleIR,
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
    switch (translation.status) {
      case 'authored':
        return [];
      case 'translated':
        return ['js-compute'];
      case 'rejected':
        return translation.reasons.map(({ code }) =>
          code in TRANSLATOR_REASONS && !ALL_CODES.includes(code)
            ? 'js-compute'
            : code,
        );
    }
  });
}

// A module an example imports but doesn't show. Each name imported from it
// stands for a field definition.
async function unshownModule(
  name: string,
  read: Map<string, ModuleSource>,
): Promise<ModuleSource> {
  let names = new Set(
    [...read.values()].flatMap(({ ir: { imports } }) =>
      imports
        .filter(({ specifier }) => specifier === `./${name}`)
        .map(({ imported }) => imported),
    ),
  );
  return await readModule(
    `${REALM}${name}.gts`,
    [
      `import { FieldDef } from '${BASE_REALM}card-api';`,
      ...[...names].map((n) => `export class ${n} extends FieldDef {}`),
    ].join('\n'),
  );
}

async function baseModule(name: string): Promise<ModuleSource | 'missing'> {
  for (let extension of ['.gts', '.ts']) {
    let url = new URL(`../../base/${name}${extension}`, import.meta.url);
    if (existsSync(url)) {
      return await readModule(
        `${BASE_REALM}${name}${extension}`,
        readFileSync(url, 'utf8'),
      );
    }
  }
  return 'missing';
}

module(basename(import.meta.filename), function () {
  testEntries(readDoc(doc));

  if (skillDocs) {
    module('the copy in the boxel-skills release', function () {
      testEntries({
        entries: skillDocs.flatMap(({ entries }) => entries),
        others: skillDocs.flatMap(({ others }) => others),
      });
    });
  }
});

function testEntries({ entries, others }: ReturnType<typeof readDoc>) {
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

  // Lint reports the parser's codes, the BXL analysis's, and those of the
  // resolver's that come from the names a module declares and imports. An entry
  // for any other code belongs to a code only the resolver gives.
  test('lint has a message for each code it reports, which links to its entry', function (assert) {
    let { rules } = createRequire(import.meta.url)(
      '@cardstack/eslint-plugin-boxel',
    );
    let messages: Record<string, string> =
      rules['definition-syntax'].meta.messages;
    let linted: string[] = [
      ...unreadReasons,
      'helper-name-mismatch',
      'non-realm-definition',
      'unknown-serializer',
      ...BXL_FORMULA_VIOLATION_CODES,
    ];
    assert.deepEqual(
      Object.keys(messages).sort(),
      entries
        .map(({ code }) => code)
        .filter((code) => linted.includes(code))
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
        let { codes, lint } = await codesIn(example);
        assert.deepEqual(codes, [], `line ${example.line}`);
        assert.deepEqual([...lint], [], `line ${example.line}: lint`);
      }
      for (let example of rejected) {
        let { codes, resolver, lint } = await codesIn(example);
        assert.deepEqual(codes, [code], `line ${example.line}`);
        assert.deepEqual(
          [...lint].filter((linted) => linted !== code),
          [],
          `line ${example.line}: lint`,
        );
        // Node indexes what the resolver accepts, so it has to reject what the
        // parser marks.
        assert.true(resolver.has(code), `line ${example.line}: resolver`);
      }
    });
  }
}
